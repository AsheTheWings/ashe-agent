# AsheAgent

AsheAgent is a single-owner agent server: one harness service that runs
an agent for its owner, with bounded child processes for PDF conversion,
and keeps its sessions alive for any number of clients, such as the web
client this repository includes. Sessions are durable and shared by every
client, with steering, queueing, fork, and rewind. The agent calls models
through the OpenAI Responses API, switches models within a session, and
keeps each session's model context in checkpoint windows. It works through
built-in tools for files, documents, images, shell commands, databases, and
the web, through Harness-Client registered tools (such as the web backend's
interactive artifacts and Chess coaching/play tools), and through MCP servers,
called directly or from code mode programs, under the owner's permission rules.

AsheAgent is in development. Nothing about it is stable yet, and its
configuration, protocol, and storage may change incompatibly at any
revision.

## Repository

The repository is a Bun workspace of eleven packages. `packages/platform`
holds the shared input layering, OpenTelemetry SDK and signal-catalog
primitives, SQLite open/dump helpers, and bounded worker-limit utilities;
`packages/harness` holds the harness input slice, store, WebSocket server,
turn loop, and the `ashe-agent` command; `packages/protocol` the protocol's
message schemas; `packages/codemode` the interpreter that runs code mode
programs; `packages/acp` the stable ACP v1 adapter over the harness
protocol; `packages/cli` the stateless `aa` CLI client and ACP entry point;
nested `packages/web/shared`, `packages/web/chess`, `packages/web/backend`,
and `packages/web/client` hold the web wire contracts, the first-party
Chess domain/engine/UI package, the Bun Full BFF web backend, and the
built-in browser client; and `packages/eval` holds the development-only
evaluation core and Harbor adapter (excluded from shipped artifacts).

## Set up

The repository's development, tests, and CI use Bun 1.4.4 exactly, and
its tasks refuse any other version. With that Bun on `PATH`:

```sh
bun install --frozen-lockfile
bun run gate
```

The agent's read-only database discovery workflow uses the official
`sqlite3` executable. Harness startup does not install it; `session_list`
reports its resolved path and availability. Bundle qualification requires
the executable on `PATH` and runs the documented queries against the
migrated bundle database.

## Build

`bun run bundle` builds, from a commit with no uncommitted changes,
`dist/ashe-agent-linux-x64.tar`: the harness executable `bin/ashe-agent`,
the CLI client `bin/aa`, the built web application under `web/` including
its backend binary, ordered migrations, and browser assets, and the
bundled notices.
`bun run release-gate` tests and qualifies the exact bundle and web image;
see [testing](docs/testing.md). CI builds the same artifacts on every push
and publishes them to the host's artifact registry.

## Use

Run the command from the repository with `bun packages/harness/src/main.ts`,
or as `bin/ashe-agent` from a bundle. A first start in development:

```sh
bun packages/harness/src/main.ts migrate
bun packages/harness/src/main.ts serve
```

Select the development profile through the process-input layer described
by [configuration](docs/configuration.md) before starting the server.

Before serving, register a GitHub OAuth app with callback
`<server origin>/v1/auth/github/callback`. Use a separate app for development
and production. Write its client secret into an owner-only file, preserving
its bytes, and configure the app, the owner's numeric GitHub user ID, and
the client origin through the config file [configuration](docs/configuration.md)
describes. For development only, a password file can stand in for the OAuth
app: write a single line of 15 to 256 characters with no trailing newline
into an owner-only file and configure it as the development password file
instead of the app.

For development, configure the web backend origin and start both the
harness and the web backend; `bun run dev:web` selects the development
profile itself, uses the same config-file loader, proxies `/v1` HTTP and
WebSocket requests to the configured development web backend URL
(defaulting to `http://127.0.0.1:7430`), and refuses an occupied port.
List the Vite host name when accessing it by a name.

`serve` also needs the providers, with each provider's API key file, and
the default model; see [configuration](docs/configuration.md). The web
backend serves the browser assets, its own authenticated state, and the
Full BFF proxy for harness HTTP and WebSocket endpoints. Start it with
the web inputs and observer credential, open the
[web client](docs/web-client.md), and sign in with the server's configured
method (**Continue with GitHub** or, in development, the password form).
[Authentication](docs/authentication.md) describes the flow and limits.

To drive sessions from a terminal or script, run `bun packages/cli/src/main.ts`
or `bin/aa` from a bundle against a running server, or run `aa exec --local`
against an ephemeral loopback harness scoped to an optional `ASHE_AGENT_HOME`
directory; see [commands](docs/commands.md#aa).

## Documentation

- [Glossary](docs/glossary.md): the terms these docs use.
- [Commands](docs/commands.md): what each `ashe-agent`, `ashe-agent-web`,
  and `aa` command does.
- [Configuration](docs/configuration.md): how inputs reach the server, the
  config file, profiles, and protected files.
- [Authentication](docs/authentication.md): GitHub and development password sign-in, logins,
  API tokens, and how connections authenticate.
- [Protocol](docs/protocol.md): how clients and the server exchange
  messages and session events.
- [Sessions](docs/sessions.md): history, input during turns, fork,
  rewind, and restarts.
- [Permissions](docs/permissions.md): how permission rules decide tool
  calls, and how clients answer permission requests.
- [Titles and skills](docs/titles-and-skills.md): titles, title files,
  user instructions, and skills, and where the server reads them.
- [Tools](docs/tools.md): the built-in tools, their permissions, and what
  they read and write.
- [Artifacts](docs/artifacts.md): owner-scoped interactive app artifacts,
  bounded TSX compilation, sandboxed iframe runtime, and synced Secondary
  Window state.
- [Content](docs/content.md): attachment projection, content measurement,
  retained tool output, and bounded PDF conversion.
- [Code mode](docs/code-mode.md): the `execute` tool, its catalog, and the
  permissions and limits of programs.
- [Model context](docs/model-context.md): what each model call carries,
  developer components, and model switching.
- [Web client](docs/web-client.md): the built-in backend, three views,
  composer recovery, inbox, signing in, and browser state.
- [Design system](DESIGN.md): web client visual tokens, layout rules,
  component primitives, and interaction guidelines.
- [Telemetry](docs/telemetry.md): the traces, metrics, and logs the server
  emits, and where it exports them.
- [Trust model](docs/trust-model.md): what the agent can reach and what
  limits it.
- [Storage](docs/storage.md): the database, its migrations, and dumps.
- [Testing](docs/testing.md): the fast gate and the command for each test
  class.
- [Evaluation](docs/evaluation.md): the `@ashe-agent/eval` scorecard/ATIF CLI,
  Harbor `0.28.0` adapter, and offline Unix-socket LLM bridge.
