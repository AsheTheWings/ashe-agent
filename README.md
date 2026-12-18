# AsheAgent

AsheAgent is a standalone cross-OS (Linux, macOS, Windows) single-owner agent
harness: one background daemon (`ashe-agent`) that runs an agent for its owner,
with bounded child processes for PDF and image conversion, and keeps its
sessions alive for any number of clients over local loopback WebSockets and
concurrent named outbound WSS remote connections. Sessions are durable and
shared by every client, with steering, queueing, fork, and rewind. The agent
calls models through the OpenAI Responses API, switches models within a
session, and keeps each session's model context in checkpoint windows. It works
through built-in tools for files, documents, images, shell commands, databases,
and the web, through Harness-Client registered tools, and through MCP servers,
called directly or from code mode programs, under the owner's permission rules.

AsheAgent is in development. Nothing about it is stable yet, and its
configuration, protocol, and storage may change incompatibly at any revision.

## Install

Prebuilt multi-OS binaries (`linux-x64`, `linux-arm64`, `darwin-arm64`,
`darwin-x64`, `windows-x64`) are published to
[npm](https://www.npmjs.com/package/ashe-agent) as the `ashe-agent` wrapper
package with pinned platform optional dependencies (`ashe-agent-<os>-<arch>`),
zero `postinstall` scripts, and both `ashe-agent` and `aa` commands (Node.js
`>= 18` required):

```sh
npm install -g ashe-agent
```

Run directly without a global install using `npx ashe-agent` or
`bunx ashe-agent`. Pass `@<version>` (for example `npm install -g ashe-agent@1.0.0`)
to install a specific SemVer release.

## Use

Start the daemon (first-run interactive setup runs automatically on a TTY when
no provider is configured):

```sh
ashe-agent up
```

Connect the running daemon to any compatible remote client over an outbound WSS
connection (paste the one-time pairing token at the prompt, or pass
`--pair-token-file <path>`):

```sh
ashe-agent connect https://hub.example.com
```

Inspect or manage the daemon, providers, remote connections, autostart, and
telemetry with `ashe-agent status`, `ashe-agent logs`, `ashe-agent down`,
`ashe-agent disconnect <name>`, `ashe-agent provider ...`,
`ashe-agent autostart install`, and `ashe-agent telemetry status`; see
[commands](docs/commands.md).

Run from a source checkout with `bun packages/harness/src/main.ts <command>`.
`serve` runs the harness in the foreground; `up` manages a detached background
daemon with an owner-only local control endpoint. Loopback clients authenticate
solely via active API tokens; see [authentication](docs/authentication.md).

To drive sessions from a terminal or script, run `aa` (`bun packages/cli/src/main.ts`
from source) with an owner-only `--token-file` against a running harness, or
run `aa exec --local` / `aa acp --local` against an ephemeral loopback harness
scoped to an optional `ASHE_AGENT_HOME` directory; see
[commands](docs/commands.md#aa).

## Releases and Upgrades

- **Release entry point:** Pushing an annotated or lightweight SemVer 2.0.0 tag
  `v<version>` on a `main` commit triggers `.github/workflows/ci.yml`, which
  validates the tag and `main` ancestry, builds and qualifies the six
  deterministic npm tarballs (`<version>+<revision>` stamped into
  `ashe-agent --version` and `aa --version`) plus `SHA256SUMS.txt`, publishes
  the qualified release bundle to the artifact registry's `releases` area, and
  runs the downstream `release` job to ingest that exact digest, publish the
  packages to npm via OIDC Trusted Publishing with Sigstore SLSA provenance,
  and create a notes-only GitHub Release.
- **Public registry:** [npm](https://www.npmjs.com/package/ashe-agent) hosts
  the wrapper package `ashe-agent` and the five platform packages
  (`ashe-agent-linux-x64`, `ashe-agent-linux-arm64`, `ashe-agent-darwin-arm64`,
  `ashe-agent-darwin-x64`, `ashe-agent-windows-x64`).
- **Consumer upgrade path:** Run `npm install -g ashe-agent@latest` (or pin
  `ashe-agent@<version>`), then run `ashe-agent restart` so the daemon applies
  any new migrations and starts the upgraded binary.

## Repository

The repository is a Bun workspace of seven packages. `packages/platform` holds
the shared cross-OS input-layering primitives, isolated Win32 FFI bindings, and
app-managed protected secret storage; `packages/harness` holds the harness
input slice, OpenTelemetry SDK and signal catalog, SQLite store, WebSocket
server, daemon lifecycle and local control IPC, multi-connection outbound
remote client manager, turn loop, and the `ashe-agent` command;
`packages/protocol` holds the Protocol v3 and remote wire schemas;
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
`dist/ashe-agent-linux-x64.tar` (or another `--target <os-arch>`, with optional
`--version <semver>` and `--vendor-telemetry-endpoint <url>`): the unified
multi-call executable `bin/ashe-agent` (dispatching `ashe-agent`, `aa` via
`__cli`, and `conversion-worker`) and the bundled harness and codemode
license/notice files. `bun run release-bundle -- --version <semver>` packs all
five platform npm tarballs (`ashe-agent-<target>-<semver>.tgz`), the wrapper
npm tarball (`ashe-agent-<semver>.tgz`), and `SHA256SUMS.txt` into
`dist/release/` and `dist/ashe-agent-release.tar`. `bun run release-gate` tests
and qualifies the exact bundle; see [testing](docs/testing.md).

## Documentation

- [Glossary](docs/glossary.md): the terms these docs use.
- [Commands](docs/commands.md): what each `ashe-agent` and `aa` command does.
- [Configuration](docs/configuration.md): how inputs reach the server, the
  config file, OS directories, remote connections, and protected files.
- [Authentication](docs/authentication.md): API tokens, owner identity, origin
  rejection, and outbound remote connection authentication.
- [Protocol](docs/protocol.md): Protocol v3 capability negotiation, unified
  items and turns, JSON-RPC methods, session events, diagnostics, and the
  single-client outbound remote wire contract.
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
  emits, operator OTLP export, and the opt-in vendor lifecycle channel.
- [Trust model](docs/trust-model.md): what the agent can reach and what limits
  it.
- [Storage](docs/storage.md): the database, its migrations, and dumps.
- [Testing](docs/testing.md): the fast gate and the command for each test
  class.
- [Evaluation](docs/evaluation.md): the `@ashe-agent/eval` scorecard/ATIF CLI,
  Harbor `0.28.0` adapter, and offline Unix-socket LLM bridge.
