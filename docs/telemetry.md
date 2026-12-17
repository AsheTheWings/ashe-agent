# Telemetry

The server emits traces, metrics, and logs through OpenTelemetry only. The
entry point starts the SDK before any other work; the rest of the server
uses the OpenTelemetry API, and Effect's spans and metrics reach the same
SDK through `@effect/opentelemetry`. Command output, such as the URL
`serve` prints and the problems a command reports, is not telemetry.

## Signals

`packages/harness/src/telemetry/signals.ts` defines the harness signal catalog
slice (with emitter and rendering helpers in
`packages/harness/src/telemetry/catalog.ts`), and `scripts/generated-files.ts`
renders it into one versioned catalog (`schemas/signals.json`) with
`bun run generate`, failing closed on conflicting attributes or duplicate
signal names.

- A span covers each protocol request, authentication included, each turn
  admission, each turn, each model call, and each tool call. Each turn starts
  its own root trace linked to any triggering request span, and carries its
  attachment projection, conversion, model, tool, and context spans as
  descendants. A model call (`ashe_agent.model_call`, timed by
  `ashe_agent.model_call.duration`) records the configured `ashe_agent.model`
  and, on failure, a stable error class (`context_overflow`,
  `model_invalid_request`, `model_auth_failed`, `model_rate_limited`,
  `model_upstream_failed`, `model_call_failed`, or `canceled` when aborted)
  without exporting response bodies, messages, prompts, or credentials. A tool call
  records whether its execution budget expired.
  A code mode program's tool calls are child spans of their `execute` call.
- WebSocket authentication and virtual relay JSON-RPC requests are covered by
  `ashe_agent.request` spans and protocol error classes. Loopback owner
  identity and retained content HTTP responses have no separate signal; their
  only output is the product response.
- Outbound relay lifecycle emits bounded low-cardinality signals:
  `ashe_agent.relay.connect` spans and `ashe_agent.relay.connections` counters
  for tunnel connection and handshake attempts, `ashe_agent.relay.streams`
  counters for virtual stream opens/closes/rejections, `ashe_agent.relay.http`
  spans and `ashe_agent.relay.http.requests` counters keyed strictly by route
  template (`identity`, `content`, `upload`, `other`) and outcome, and
  `ashe_agent.relay.rejected` (ERROR) / `ashe_agent.relay.disconnected` (WARN)
  logs using stable error classes (`relay_unauthorized`, `relay_revoked`,
  `relay_harness_mismatch`, `relay_unsupported_version`, `relay_protocol_error`,
  `relay_disconnected`), never recording tokens or message payloads.
- Each client action has a span from opening to settlement,
  with its name and bounded outcome; its duration is a histogram. Action
  arguments and results, question text, answer text, and permission notes
  are not attributes or span events.
- Content work has spans for upload staging, retained tool output, attachment
  projection, and each bounded PDF or image conversion job; conversion
  duration is a histogram. Outcomes, routes, capture-loss presence, and error
  classes are bounded attributes. Upload status is represented by success,
  invalid, or quota outcome and never by bytes, filenames, or digests. A
  failed retention also emits a warning log.
- Harness-Client primitive work emits bounded spans for title/tool
  registration, developer notifications, and session-scoped raster storage
  (`ashe_agent.client.operation`, carrying bounded
  `ashe_agent.client.operation` and `ashe_agent.client.outcome` attributes) and
  dispatched client tool calls (`ashe_agent.client.tool_invocation`, with
  duration histogram `ashe_agent.client.tool_invocation.duration`), using
  stable error classes (`client_tool_unavailable`, `client_tool_timeout`,
  `client_provider_conflict`) and never exporting title instructions, tool
  arguments, notification text, or image bytes.
- Named agent SQLite database operations emit spans
  (`ashe_agent.agent_db.operation`) and duration histograms
  (`ashe_agent.agent_db.duration`) covering `list`, `schema`, `query`,
  `execute`, and `delete`, carrying only the bounded operation kind and stable
  error class (`agent_db_invalid_name`, `agent_db_not_found`,
  `agent_db_forbidden_sql`, `agent_db_limit_exceeded`, `agent_db_sql_failed`),
  never dynamic database names, SQL text, parameter values, or query rows.
- Session communication spans record the operation and error class for
  message, fork, subscribe, unsubscribe, list, and set_title calls.
- `ashe_agent.title_generation` covers each background automatic session title
  model call, recording the configured model id and `title_generation_failed`
  (or `canceled` on shutdown) when it fails.
- `ashe_agent.memory.coherence` covers each background shared-memory coherence
  verification run (with duration histogram
  `ashe_agent.memory.coherence.duration`), recording the configured model id,
  trigger (`compaction` or `idle`), bounded outcome (`clean`, `updated`,
  `max_steps`, `failed`, or `canceled`), and `memory_coherence_failed` (or
  `canceled` on shutdown) when it fails, without ever exporting memory file
  contents or diffs.
- Context work has spans of its own: each workflow span (`ashe_agent.workflow`),
  a child of its turn's span; each tool result clearing, compaction, research, and
  handoff call, validation, and checkpoint window construction; each
  `context_ask_question` wait; and each reconciliation of a delivery's
  sources, timelines check, timelines publish, turn snapshot, and rewind
  restore, as children of the running turn's span when there is one.
- Histograms record turn, model call, tool call, and client action durations
  in seconds.
- Histograms record the estimated tokens each clearing freed and each
  built checkpoint window's estimated size, its harness instructions and
  seed; a counter counts failed validations.
- Log records report protocol requests that failed with an internal
  error, MCP servers that failed to connect or were lost, MCP tool names that
  collide (naming the shared registered name and each colliding tool with its
  server), and minimal non-PII lifecycle events (`ashe_agent.lifecycle.startup`
  and `ashe_agent.lifecycle.crash`, carrying only `os.type`, `host.arch`, and
  bounded `ashe_agent.crash.kind`).

Attributes are bounded: configured model ids, registered tool names,
configured MCP server names, protocol method names, outcomes, attempt
numbers, turn causes, declared action names, and error classes. A failed turn whose failure code is an error
class, such as `compaction_failed`, carries that class; a reconciliation
or construction that could not read the user instructions carries
`user_instructions_unreadable`. A method or tool name that the protocol
or the offered tools do not define is recorded as `unknown`. No signal
carries prompts, model
output, tool arguments or results, shell commands or output, file
contents, attachment names or bytes, conversion paths, search queries, URLs,
program code, passwords, or tokens, nor timeline entries, component text,
questions, answers, or feedback; a log record's body is its catalog
description.

Every signal carries `service.namespace` `ashe-agent`, `service.name`
`ashe-agent-server`, `service.version` set to the build version/revision
(`<version>+<revision>` on release builds, `<revision>` otherwise), a
`service.instance.id` new for each process, and
`deployment.environment.name` from the server's input.

## Export

Operator telemetry and opt-in vendor lifecycle telemetry are separate channels:

- **Operator channel:** Each signal's exporter is `otlp`, `console`, or `none`,
  with one selection for traces, metrics, and logs in the input schema. When
  no `OTEL_*` exporter or endpoint layer is configured, operator OTLP export
  stays dormant. When any `OTEL_*_EXPORTER` is explicitly set to `otlp` in a
  layer without `OTEL_EXPORTER_OTLP_ENDPOINT`, validation fails closed with
  status 2. Active `otlp` exporters send over HTTP, as protobuf or JSON, to
  `<endpoint>/v1/traces`, `/v1/metrics`, and `/v1/logs`. Export headers, which
  may carry the endpoint's credentials, come only from a protected file of
  `name=value` lines whose values are percent-decoded per the OpenTelemetry
  OTLP headers convention; the server sends them with every export and never
  records them. `serve` and `check` refuse a malformed headers file as an
  invalid input, with status 2, naming the line, never its content.
- **Opt-in vendor lifecycle channel:** Controlled by `vendorTelemetryOptIn`
  (default `false`, toggled via `ashe-agent telemetry enable | disable`). This
  channel is active only when both `vendorTelemetryOptIn` is `true` and the
  binary was built with a non-null `--vendor-telemetry-endpoint <url>` (default
  `null`). It exports only `ashe_agent.lifecycle.startup` and
  `ashe_agent.lifecycle.crash` LogRecords with `service.version`, `os.type`,
  `host.arch`, and bounded `ashe_agent.crash.kind` over OTLP/HTTP with bounded
  timeouts and silent drop on export failure.

Spans and log records leave in batches and metrics every 60 seconds, each
export bounded by 10 seconds. A failed export is dropped, with no other
destination. When `serve` stops, it flushes what it holds within 10
seconds. [Configuration](configuration.md) describes how inputs reach the
server.
