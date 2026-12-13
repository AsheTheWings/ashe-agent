# AsheAgent

AsheAgent is a standalone headless single-owner agent harness: one server
process (`ashe-agent`) that runs an agent for its owner, with bounded child
processes for PDF and image conversion, and keeps its sessions alive for any
number of clients over local loopback WebSockets or an optional outbound WSS
reverse-tunnel relay. Sessions are durable and shared by every client, with
steering, queueing, fork, and rewind. The agent calls models through the OpenAI
Responses API, switches models within a session, and keeps each session's model
context in checkpoint windows. It works through built-in tools for files,
documents, images, shell commands, databases, and the web, through
Harness-Client registered tools, and through MCP servers, called directly or
from code mode programs, under the owner's permission rules.

AsheAgent is in development. Nothing about it is stable yet, and its
configuration, protocol, and storage may change incompatibly at any revision.

## Repository

The repository is a Bun workspace of seven packages. `packages/platform` holds
the shared input-layering primitives; `packages/harness` holds the harness
input slice, OpenTelemetry SDK and signal catalog, SQLite store, WebSocket
server, outbound relay client, turn loop, and the `ashe-agent` command;
`packages/protocol` holds the protocol v2 and relay wire schemas;
`packages/codemode` holds the interpreter that runs code mode programs;
`packages/acp` holds the stable ACP v1 adapter over the harness protocol;
`packages/cli` holds the stateless `aa` CLI client and ACP entry point; and
`packages/eval` holds the development-only evaluation core and Harbor adapter
(excluded from shipped artifacts).

## Set up

The repository's development, tests, and CI use Bun 1.4.4 exactly, and its
tasks refuse any other version. With that Bun on `PATH`:

```sh
bun install --frozen-lockfile
bun run gate
```

The agent's read-only database discovery workflow uses the official `sqlite3`
executable. Harness startup does not install it; `session_list` reports its
resolved path and availability. Bundle qualification requires the executable on
`PATH` and runs the documented queries against the migrated bundle database.

## Build

`bun run bundle` builds, from a commit with no uncommitted changes,
`dist/ashe-agent-linux-x64.tar`: the harness executable `bin/ashe-agent`, the
CLI client `bin/aa`, and the bundled harness and codemode license/notice files.
`bun run release-gate` tests and qualifies the exact bundle; see
[testing](docs/testing.md). CI builds the same bundle on every push and
publishes it to the artifact registry.

## Use

Run the command from the repository with `bun packages/harness/src/main.ts`, or
as `bin/ashe-agent` from a bundle. A first start in development:

```sh
bun packages/harness/src/main.ts migrate
bun packages/harness/src/main.ts token create local
bun packages/harness/src/main.ts serve
```

Select the development or production profile through the process-input layer
described by [configuration](docs/configuration.md) before starting the server.
`serve` requires configured `providers` (each with its protected `apiKeyFile`)
and `defaultModel`. Loopback clients authenticate solely via active API tokens;
see [authentication](docs/authentication.md).

To connect a self-hosted harness to a remote relay hub over an outbound WSS
reverse tunnel without opening inbound ports, exchange a one-time pairing token
and configure the relay endpoint and connector token file:

```sh
bun packages/harness/src/main.ts relay pair \
  --url https://relay.example.com \
  --pair-token-file /path/to/pair-token
```

To drive sessions from a terminal or script, run `bun packages/cli/src/main.ts`
or `bin/aa` from a bundle with an owner-only `--token-file` against a running
server, or run `aa exec --local` / `aa acp --local` against an ephemeral
loopback harness scoped to an optional `ASHE_AGENT_HOME` directory; see
[commands](docs/commands.md#aa).

## Documentation

- [Glossary](docs/glossary.md): the terms these docs use.
- [Commands](docs/commands.md): what each `ashe-agent` and `aa` command does.
- [Configuration](docs/configuration.md): how inputs reach the server, the
  config file, profiles, relay inputs, and protected files.
- [Authentication](docs/authentication.md): API tokens, owner identity, origin
  rejection, and outbound relay connector authentication.
- [Protocol](docs/protocol.md): protocol v2 capability negotiation, JSON-RPC
  methods, session events, and the multiplexed outbound WSS relay contract.
- [Sessions](docs/sessions.md): history, input during turns, fork, rewind, and
  restarts.
- [Permissions](docs/permissions.md): how permission rules decide tool calls,
  and how clients answer permission requests.
- [Titles and skills](docs/titles-and-skills.md): titles, title files, user
  instructions, and skills, and where the server reads them.
- [Tools](docs/tools.md): the built-in tools, Harness-Client tools, their
  permissions, and what they read and write.
- [Content](docs/content.md): attachment projection, content measurement,
  retained tool output, and bounded PDF conversion.
- [Code mode](docs/code-mode.md): the `execute` tool, its catalog, and the
  permissions and limits of programs.
- [Model context](docs/model-context.md): what each model call carries,
  developer components, and model switching.
- [Telemetry](docs/telemetry.md): the traces, metrics, and logs the server
  emits, and where it exports them.
- [Trust model](docs/trust-model.md): what the agent can reach and what limits
  it.
- [Storage](docs/storage.md): the database, its migrations, and dumps.
- [Testing](docs/testing.md): the fast gate and the command for each test
  class.
- [Evaluation](docs/evaluation.md): the `@ashe-agent/eval` scorecard/ATIF CLI,
  Harbor `0.28.0` adapter, and offline Unix-socket LLM bridge.
