# Configuration

Every value AsheAgent reads as configuration is an *input*. Each package
declares only its own input catalog slice (with shared layering, telemetry,
and bounded-worker primitives in `packages/platform/src/inputs/`), and
`scripts/generated-files.ts` composes them into one repository-wide schema
and `.env` (failing closed on duplicate keys or environment variables):

- [`.env`](../.env) lists every process input with its development
  default, for reading. No process or tool loads it.
- [`schemas/config.schema.json`](../schemas/config.schema.json) describes
  the composed config-file keys across binaries (each binary validates its
  own config file against only its own slice).

These two files own each input's name, shape, and default; the docs
explain how the inputs behave.

Run `bun run generate` after changing the schema; a conformance test fails
while either file differs from what the schema gives.

## Profiles

The profile selector chooses `production` (default) or `development`. Each
input's default applies only to the profiles it is safe for. An input with no
default in the selected profile is required, and a process refuses to start
without it. `production` provides safe personal-harness defaults (loopback
`127.0.0.1:7430`, system IANA time zone with `UTC` fallback, dormant unconfigured
operator OTLP, and TLS-required remote connections) while keeping `providers`
and `defaultModel` required when serving. The `cli` entry point (`aa`) resolves
only CLI-scoped inputs and requires no profile selector.

## Layers

A process merges its inputs from these layers, each overriding the ones
before it:

1. the schema's defaults for the selected profile;
2. the config file;
3. protected files;
4. process input, the environment variables the `.env` names.

Every layer is optional. An absent layer falls through; a present layer
that is unreadable or malformed stops the process. Each process validates
only the inputs it uses, after merging, and reports every invalid or
missing input by name before doing any other work. A report never
contains a protected value.

An invalid profile stops the process too, and the other layers are still
checked so that their problems are reported with it. Without a valid profile,
an input falls back only to a default every profile shares, and no input is
reported missing.

## The config file

The config file is a JSON object whose keys are input names for that binary
(`config.json` for `ashe-agent` and `cli.json` for `aa`). Each binary's
config-file input names its path, which lies under the OS configuration
directory by default. A missing file is skipped. A key that is not an input
of that binary or names a protected input makes the file invalid, and so does
a value the input's shape refuses. The profile, `ASHE_AGENT_HOME`, and the
config file's own path come only from process input or their defaults, so the
file cannot set them either.

Values that are structured, such as the providers or the permission
rules, are JSON in process input too.
[Permissions](permissions.md) explains the rules.

## Protected inputs

A protected input grants access or identity, such as a provider's API key or a
remote connection's connector token. Its value is read only from a file that a
configuration input names, for example a provider's `apiKeyFile` or a
connection's `tokenFile`, never from the config file or the environment.

On Linux and macOS, the file must not be accessible to its group or others
(mode `0600`). On Windows, the file must carry an owner-only NTFS DACL
(rejecting non-owner ACEs); app-managed secrets written under
`<stateDir>/secrets/` by `ashe-agent setup`, `provider add`, or `connect` are
stored as DPAPI-protected envelopes (`CRYPTPROTECT_UI_FORBIDDEN`) with
owner-only NTFS DACLs and decrypted transparently when read. Operator-managed
plaintext secret files at explicit `*File` paths work on every OS as long as
their permissions are owner-only, and their bytes are used exactly as stored.

## Paths

Path inputs must be absolute (POSIX `/…`, or Windows drive `C:\…` and UNC
`\\server\share\…` paths). When the optional `ASHE_AGENT_HOME` root override is
unset, default directories follow each operating system's conventions:

- **Linux:** `$XDG_CONFIG_HOME/ashe-agent` (`~/.config/ashe-agent`),
  `$XDG_STATE_HOME/ashe-agent` (`~/.local/state/ashe-agent`), and
  `$XDG_CACHE_HOME/ashe-agent` (`~/.cache/ashe-agent`).
- **macOS:** `~/Library/Application Support/ashe-agent` for config and state
  and `~/Library/Caches/ashe-agent` for cache (honoring explicit
  `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, and `XDG_CACHE_HOME` overrides).
- **Windows:** `%APPDATA%\ashe-agent` for config and
  `%LOCALAPPDATA%\ashe-agent\state` / `%LOCALAPPDATA%\ashe-agent\cache` for
  state and cache.

When `ASHE_AGENT_HOME` is set to an absolute directory, every default
path resolves under that root instead: `config.json`, `cli.json`, `AGENTS.md`,
`titles/`, `skills/` as the sole default skill root, `state/`, and
`cache/scratch/`. Setting any individual path input still overrides that scoped
default.

The scratch root holds each session's scratch target, which the
session's `scratch` symlink points to. Its files are disposable and its
default is under the cache directory, so operators may place it on other
storage, such as a volume excluded from backups; the state directory
holds everything a session must keep. [Storage](storage.md#session-files)
explains both.

## The user's time zone

The user's time zone is an IANA zone name. The session facts and each
dates changed component give the user's date in it beside the server's
date in the server's own zone, as [model context](model-context.md#developer-components)
explains. Development defaults it to `UTC`; production defaults it to the
host's resolved IANA time zone (falling back to `UTC`).

## Providers and models

`providers` maps each provider id to one OpenAI Responses endpoint: its
`baseURL`, the `apiKeyFile` holding its protected API key, and its
`models`, keyed by the provider's own model ids. A provider id holds no
`/`. A model's id is `<provider>/<model>`, such as `main/gpt-6.1` or
`router/org/model` for the model `org/model` of the provider `router`;
the server splits an id at its first `/` and sends the provider its own
model id. `serve` reads every provider's key file before it starts, and
the providers must register at least one model.

```json
{
  "providers": {
    "main": {
      "baseURL": "https://api.example.com/v1",
      "apiKeyFile": "/run/ashe-agent/main-api-key",
      "models": {
        "thinker": {
          "name": "Thinker",
          "limit": { "context": 400000 },
          "capabilities": { "input": ["text", "image"], "reasoning": { "efforts": ["low", "medium", "high"] } },
          "reasoningEffort": "medium"
        }
      }
    }
  },
  "defaultModel": "main/thinker"
}
```

Each model entry declares its input kinds, any of `text`, `image`, and
`pdf`; whether it accepts a temperature; and the reasoning efforts it
lists, if it reasons. Native PDF support is declared explicitly and is
never inferred from image support. Its settings, each optional, are the
`maxCheckpointWindowSize`, the `temperature`, and the `reasoningEffort`. A
setting the capabilities do not allow is refused, such as an effort the
model does not list or a temperature for a model that accepts none, and
so is a `maxCheckpointWindowSize` above `limit.context`. `name` is shown to
clients; it defaults to the id.

`defaultModel` is the model a session starts with when neither its title's
`preferredSettings` nor the request names one. Every model id an input
names, `defaultModel` and each title's `preferredSettings.model.id`
included, must be registered.

### Selected and derived settings

A session's selection is its `title`, `model` (`id`, `temperature`,
`reasoningEffort`), and `maxCheckpointWindowSize`. A requested selection can
explicitly clear `model.id`, `model.temperature`, `model.reasoningEffort`,
or `maxCheckpointWindowSize` to `null`; omission preserves the active value.
Admission persists a new immutable selection revision only when those
selected values change, and remembers each title's `{ model,
maxCheckpointWindowSize }` in `session_title_settings` so switching titles
back and forth restores each title's preferences. Changing `model.id` resets
`temperature`, `reasoningEffort`, and `maxCheckpointWindowSize` to `null`
unless the same selection patch sets them explicitly.

When a selected `temperature`, `reasoningEffort`, or
`maxCheckpointWindowSize` is `null`, the turn falls back to the active
model entry's setting and default. A running AgentTurn keeps the selection
and title policy it started with.
[Titles and skills](titles-and-skills.md#titles) owns title selection and
[model context](model-context.md) explains what each call sends.

The server loads titles, model entries, and permission policy once at
startup. Changing them requires a restart.

### The working margin

A turn's max checkpoint window size is its selected
`maxCheckpointWindowSize`, else the model entry's `maxCheckpointWindowSize`,
else `limit.context` capped at 480,000 tokens. After the seed's allowance of
106,000 tokens, 10,000 for tool definitions, and a reserve of 40,000, every
configured model and every title's `preferredSettings.maxCheckpointWindowSize`
must leave a working margin of at least 100,000 tokens and must not exceed
the model's `limit.context`. Startup stops on any violation, naming the
model or title and the margin. Dynamic per-session and per-turn selections
enforce the same bounds.

### Auxiliary models

The auxiliary models name the model of each auxiliary task: `compaction`
and `research`, which summarize conversation and research files into
timeline entries; `handoff`, which summarizes a checkpoint window that
filled up; and `title`, which generates session titles. Each is optional
and must be registered; a task without one runs on the model of the
session's latest turn. Background shared-memory coherence also has an optional
registered model input (falling back to the triggering session's model, else
`defaultModel`). Auxiliary calls use their model's lowest auxiliary reasoning
effort rather than the main turn's or model entry's effort.
[Model context](model-context.md) explains the tasks.

The model and graph libraries' own process variables configure nothing:
`serve` removes them, as [model context](model-context.md) explains.

### Content conversion

PDF page slicing, fallback PDF page rendering, and bounded image optimization
run in short-lived child processes of `ashe-agent`. On Linux, workers launch
through util-linux `prlimit` and verify their own data, stack, and CPU limits
via `/proc/self/limits` before processing; on macOS, workers run under POSIX
`ulimit` bounds plus parent-enforced wall deadlines and byte ceilings; on
Windows, workers attach to a Win32 Job Object enforcing memory limits and
kill-on-close termination alongside wall deadlines and byte ceilings. Active
and queued work are bounded separately, and cancellation, failure, or overflow
reaps the worker without an unrestricted fallback.
[Content](content.md#media-conversion) owns media representation routes, and
[trust model](trust-model.md) states the limits of this isolation.

## Remote connections

`serve` accepts an optional `connections` map (declared in
[`schemas/config.schema.json`](../schemas/config.schema.json)) mapping each
connection name to `{ url, tokenFile, enabled? }` alongside shared tunnel
limits: maximum concurrent virtual streams, maximum relay frame byte size
(floor `65536`), and maximum reconnect backoff delay. Each enabled entry opens
an independent outbound WebSocket reverse tunnel alongside local loopback
clients.

Validation fails closed when any connection's protected token file is
group/other-accessible, empty, or multi-line, or when a non-TLS `ws://` URL is
used in `production` or against a non-loopback host in `development`.
`ashe-agent connect` and `ashe-agent disconnect` update `connections` and
hot-reload active tunnels over the daemon control endpoint without dropping
active sessions. [Protocol](protocol.md#outbound-relay-protocol) and
[authentication](authentication.md#outbound-relay-authentication) own the wire
contract and pairing lifecycle.

## Changing configuration

The server reads its inputs once at start, except `connections`, which
hot-reloads through the daemon control endpoint (`ashe-agent connect` and
`ashe-agent disconnect`). Changing providers, titles, `defaultTitle`, or other
inputs takes a restart (`ashe-agent restart`).
Title files, the global instructions file, and the skills are read when a
session is created and again with each delivery into a turn, as
[titles and skills](titles-and-skills.md#title-files-and-user-instructions)
explains. Their changes reach a running session only at a UserTurn
boundary; they do not replace the active AgentTurn's profile.

## Finite execution budgets

The tool timeout inputs configure one elapsed-time policy for every tool
invocation. A global limit is a positive duration in milliseconds. Exact
overrides are keyed by registered tool name, with each value a positive
duration or `null`. An exact override replaces the global limit, and
`null` removes only that local limit, not an ancestor's deadline or
cancellation. The schema owns the input names, shapes, and profile
defaults.

The budget runs from before validation through permission collection,
execution, and settlement. A code mode child inherits the earlier of its
own and its parent's deadline. [Tools](tools.md#execution-budget) owns the
observable timeout and partial-effect behavior; [code mode](code-mode.md#limits-and-confinement-boundary)
owns its call and output limits.

## What else the inputs configure

The schema names every input; these docs explain what each group does:

- [Permissions](permissions.md): the permission rules.
- [Titles and skills](titles-and-skills.md): the titles, `defaultTitle`,
  the titles directory, the global instructions file, and the skill roots.
- [Tools](tools.md): the shell defaults, such as each command's yield
  time, output budget, and environment file, and the processes a session
  may hold; the Exa API key file, whose presence offers the web tools; and
  the MCP servers, each reached over stdio or Streamable HTTP.
- [Storage](storage.md#agent-databases): bounded agent SQLite database count,
  per-database byte cap (at least one 4096-byte page), query row and result
  byte limits, and SQLite busy timeout.
- [Storage](storage.md#shared-memory) and
  [model context](model-context.md#background-memory-coherence): shared memory
  per-file character limit, maximum file count (at least 2 for built-ins),
  background coherence idle delay, and optional coherence model.
- [Code mode](code-mode.md): the limits on each program's tool calls
  and output.
- [Telemetry](telemetry.md): operator OTLP exporter selections (dormant when
  unconfigured; fail-closed when explicit `otlp` lacks an endpoint), OTLP
  endpoint/protocol/headers, deployment environment, and opt-in
  `vendorTelemetryOptIn`.
- [Commands](commands.md#aa): the `aa` CLI client's server endpoint,
  protected API token file, local harness binary path, and default session
  selection settings.
