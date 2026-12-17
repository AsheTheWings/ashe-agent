import { createSignalEmitter, SCOPE, type SignalSlice, type SpanNotes as GenericSpanNotes } from "./catalog.ts"

export { SCOPE }

/** Stable harness error classes, carried as `error.type`. */
export const ERROR_CLASSES = [
  "invalid_request",
  "method_not_found",
  "invalid_params",
  "unauthenticated",
  "authentication_failed",
  "not_found",
  "conflict",
  "already_resolved",
  "invalid_input",
  "unsupported_version",
  "internal",
  "model_call_failed",
  "model_invalid_request",
  "model_auth_failed",
  "model_rate_limited",
  "model_upstream_failed",
  "missing_usage",
  "context_overflow",
  "turn_failed",
  "canceled",
  "interrupted",
  "mcp_connect_failed",
  "mcp_disconnected",
  "mcp_not_answering",
  "compaction_failed",
  "research_failed",
  "handoff_failed",
  "checkpoint_window_failed",
  "timelines_check_failed",
  "timelines_publish_failed",
  "snapshot_failed",
  "restore_failed",
  "user_instructions_unreadable",
  "attachment_unsupported",
  "conversion_failed",
  "conversion_timeout",
  "conversion_output",
  "retention_failed",
  "upload_invalid",
  "upload_quota",
  "title_generation_failed",
  "agent_db_invalid_name",
  "agent_db_not_found",
  "agent_db_forbidden_sql",
  "agent_db_limit_exceeded",
  "agent_db_sql_failed",
  "client_tool_unavailable",
  "client_tool_timeout",
  "client_provider_conflict",
  "memory_coherence_failed",
  "relay_unauthorized",
  "relay_revoked",
  "relay_harness_mismatch",
  "relay_unsupported_version",
  "relay_protocol_error",
  "relay_disconnected",
] as const

export type ErrorClass = (typeof ERROR_CLASSES)[number]

export const TURN_STATUSES = ["finished", "failed", "canceled", "interrupted"] as const
export const TOOL_OUTCOMES = ["success", "failed", "canceled", "declined", "interrupted"] as const
export const WORKFLOW_KINDS = ["context_management"] as const
export const CONTEXT_TRIGGERS = ["threshold", "limit"] as const
export const VALIDATION_RESULTS = ["passed", "failed"] as const
export const QUESTION_OUTCOMES = ["answered", "message", "canceled"] as const
export const ACTION_OUTCOMES = ["completed", "canceled", "timedOut", "disconnected", "failed"] as const
export const CHECKPOINT_WINDOW_CAUSES = ["creation", "context_management"] as const
export const SUBSCRIPTION_SUPPRESSION_REASONS = ["reentry"] as const
export const AGENT_DB_OPERATIONS = ["list", "schema", "query", "execute", "delete"] as const
export const CLIENT_PRIMITIVE_OPERATIONS = [
  "register_titles",
  "register_tools",
  "tool_invoke",
  "notify",
  "content_store",
] as const
export const CLIENT_PRIMITIVE_OUTCOMES = [
  "ok",
  "deduplicated",
  "conflict",
  "rate_limited",
  "unavailable",
  "timeout",
  "canceled",
  "invalid",
  "failed",
] as const
export const MEMORY_COHERENCE_TRIGGERS = ["compaction", "idle"] as const
export const MEMORY_COHERENCE_OUTCOMES = ["clean", "updated", "max_steps", "failed", "canceled"] as const
export const RELAY_CONNECT_OUTCOMES = ["connected", "rejected", "failed"] as const
export const RELAY_STREAM_ACTIONS = ["open", "close", "rejected"] as const
export const RELAY_HTTP_ROUTES = ["identity", "content", "upload", "other"] as const
export const RELAY_HTTP_OUTCOMES = ["ok", "not_found", "conflict", "overloaded", "canceled", "failed"] as const
export const CRASH_KINDS = ["uncaught_exception", "unhandled_rejection", "serve_failed"] as const

export const ATTRIBUTES = {
  "rpc.method": { type: "string", description: "The protocol method, or `unknown` for a method the protocol does not define." },
  "error.type": { type: "string", values: ERROR_CLASSES, description: "The error class of a failed operation." },
  "ashe_agent.model": { type: "string", description: "A configured model id." },
  "ashe_agent.turn.status": { type: "string", values: TURN_STATUSES, description: "How a turn ended." },
  "ashe_agent.turn.cause": {
    type: "string",
    values: ["user", "notification", "continuation", "retry"] as const,
    description: "What input admitted a turn.",
  },
  "ashe_agent.tool": { type: "string", description: "A tool's registered name: a built-in tool's or a configured MCP server's." },
  "ashe_agent.tool.outcome": { type: "string", values: TOOL_OUTCOMES, description: "How a tool call ended." },
  "ashe_agent.tool.in_program": { type: "boolean", description: "Whether a code mode program made the call." },
  "ashe_agent.tool.timed_out": { type: "boolean", description: "Whether the call exhausted its execution deadline." },
  "ashe_agent.mcp.server": { type: "string", description: "A configured MCP server's name." },
  "ashe_agent.mcp.collision.servers": {
    type: "string[]",
    description: "The configured MCP server of each colliding tool, in the order of `ashe_agent.mcp.collision.tools`.",
  },
  "ashe_agent.mcp.collision.tools": { type: "string[]", description: "The colliding tools' names as their MCP servers list them." },
  "ashe_agent.workflow.kind": {
    type: "string",
    values: WORKFLOW_KINDS,
    description: "Which multi-turn session workflow ran.",
  },
  "ashe_agent.workflow.trigger": {
    type: "string",
    values: CONTEXT_TRIGGERS,
    description: "What started ContextManagement: the reserve running short, or the checkpoint window limit.",
  },
  "ashe_agent.workflow.constructed": { type: "boolean", description: "Whether ContextManagement built the next checkpoint window." },
  "ashe_agent.clearing.attempt": { type: "int", description: "Which of ContextManagement's three clearings ran, from 1." },
  "ashe_agent.validation.attempt": { type: "int", description: "Which of ContextManagement's validations ran, from 1." },
  "ashe_agent.validation.result": { type: "string", values: VALIDATION_RESULTS, description: "Whether a validation passed." },
  "ashe_agent.question.outcome": {
    type: "string",
    values: QUESTION_OUTCOMES,
    description: "How a question wait ended: answered, ended by a steered user message, or canceled with its turn.",
  },
  "ashe_agent.action.name": { type: "string", description: "A declared client action's name." },
  "ashe_agent.action.outcome": { type: "string", values: ACTION_OUTCOMES, description: "How a client action settled." },
  "ashe_agent.checkpoint_window.cause": {
    type: "string",
    values: CHECKPOINT_WINDOW_CAUSES,
    description: "Why a checkpoint window was built: session creation or ContextManagement.",
  },
  "ashe_agent.subscription.suppression_reason": {
    type: "string",
    values: SUBSCRIPTION_SUPPRESSION_REASONS,
    description: "Why an automatic subscription delivery was suppressed.",
  },
  "ashe_agent.content.operation": {
    type: "string",
    values: ["retention", "projection", "upload"] as const,
    description: "Which bounded content operation emitted the signal.",
  },
  "ashe_agent.content.outcome": {
    type: "string",
    values: ["success", "failed", "partial", "unavailable"] as const,
    description: "How a content operation ended.",
  },
  "ashe_agent.content.capture_loss": {
    type: "boolean",
    description: "Whether producer capture omitted bytes before retention.",
  },
  "ashe_agent.media.route": {
    type: "string",
    values: ["image", "native-pdf", "pdf-pages", "document", "text", "placeholder"] as const,
    description: "The model-facing representation selected for one attachment.",
  },
  "ashe_agent.conversion.outcome": {
    type: "string",
    values: ["success", "invalid", "failed", "timeout", "output", "queue", "canceled", "unsupported"] as const,
    description: "How a bounded conversion worker job ended.",
  },
  "ashe_agent.communication.action": {
    type: "string",
    values: ["message", "subscribe", "unsubscribe", "fork", "list", "set_title"] as const,
    description: "The session communication operation.",
  },
  "ashe_agent.agent_db.operation": {
    type: "string",
    values: AGENT_DB_OPERATIONS,
    description: "The named agent SQLite database operation.",
  },
  "ashe_agent.client.operation": {
    type: "string",
    values: CLIENT_PRIMITIVE_OPERATIONS,
    description: "The Harness-Client registration, invocation, notification, or content store operation.",
  },
  "ashe_agent.client.outcome": {
    type: "string",
    values: CLIENT_PRIMITIVE_OUTCOMES,
    description: "How a Harness-Client primitive operation ended.",
  },
  "ashe_agent.memory.coherence.trigger": {
    type: "string",
    values: MEMORY_COHERENCE_TRIGGERS,
    description: "What triggered a background shared-memory coherence run.",
  },
  "ashe_agent.memory.coherence.outcome": {
    type: "string",
    values: MEMORY_COHERENCE_OUTCOMES,
    description: "How a background shared-memory coherence run ended.",
  },
  "ashe_agent.relay.connect.outcome": {
    type: "string",
    values: RELAY_CONNECT_OUTCOMES,
    description: "How an outbound relay connection and handshake attempt ended.",
  },
  "ashe_agent.relay.stream.action": {
    type: "string",
    values: RELAY_STREAM_ACTIONS,
    description: "Lifecycle event for a multiplexed virtual relay stream.",
  },
  "ashe_agent.relay.http.route": {
    type: "string",
    values: RELAY_HTTP_ROUTES,
    description: "Route template dispatched over a virtual relay HTTP request.",
  },
  "ashe_agent.relay.http.outcome": {
    type: "string",
    values: RELAY_HTTP_OUTCOMES,
    description: "How a virtual relay HTTP dispatch ended.",
  },
  "os.type": {
    type: "string",
    description: "Operating system platform running the harness binary.",
  },
  "host.arch": {
    type: "string",
    description: "CPU architecture running the harness binary.",
  },
  "ashe_agent.crash.kind": {
    type: "string",
    values: CRASH_KINDS,
    description: "Low-cardinality classification of a fatal harness lifecycle failure.",
  },
} as const

export type AttributeName = keyof typeof ATTRIBUTES
export type SpanNotes = GenericSpanNotes<AttributeName, ErrorClass>

export const SPANS = {
  "ashe_agent.request": { description: "One protocol request, authentication included.", attributes: ["rpc.method", "error.type"] },
  "ashe_agent.turn_admission": {
    description: "Admitting one turn's inputs and recording its immutable membership.",
    attributes: ["ashe_agent.turn.cause", "error.type"],
  },
  "ashe_agent.turn": {
    description: "One turn, from its start to its end.",
    attributes: ["ashe_agent.model", "ashe_agent.turn.cause", "ashe_agent.turn.status", "error.type"],
  },
  "ashe_agent.model_call": { description: "One model call of a turn.", attributes: ["ashe_agent.model", "error.type"] },
  "ashe_agent.tool_call": {
    description: "One tool call, a code mode program's calls included as children of their execute call.",
    attributes: [
      "ashe_agent.tool",
      "ashe_agent.tool.outcome",
      "ashe_agent.tool.in_program",
      "ashe_agent.tool.timed_out",
      "error.type",
    ],
  },
  "ashe_agent.action": {
    description: "One client action, from assignment to settlement.",
    attributes: ["ashe_agent.action.name", "ashe_agent.action.outcome", "error.type"],
  },
  "ashe_agent.workflow": {
    description: "One multi-turn session workflow, from its start to completion or settlement.",
    attributes: ["ashe_agent.workflow.kind", "ashe_agent.workflow.trigger", "ashe_agent.workflow.constructed", "error.type"],
  },
  "ashe_agent.clearing": { description: "One tool result clearing during ContextManagement.", attributes: ["ashe_agent.clearing.attempt"] },
  "ashe_agent.compaction_call": { description: "One compaction call for a checkpoint window.", attributes: ["ashe_agent.model", "error.type"] },
  "ashe_agent.research_call": { description: "One research call for a research file.", attributes: ["ashe_agent.model", "error.type"] },
  "ashe_agent.handoff_call": { description: "One handoff call during ContextManagement.", attributes: ["ashe_agent.model", "error.type"] },
  "ashe_agent.question_wait": {
    description: "One `context_ask_question` call waiting for its answer.",
    attributes: ["ashe_agent.question.outcome", "error.type"],
  },
  "ashe_agent.checkpoint_window_construction": {
    description: "Building one checkpoint window's harness seed.",
    attributes: ["ashe_agent.checkpoint_window.cause", "error.type"],
  },
  "ashe_agent.reconciliation": {
    description: "Comparing a delivery's sources with what the checkpoint window knows.",
    attributes: ["error.type"],
  },
  "ashe_agent.validation": {
    description: "One validation of ContextManagement's research files and timelines draft.",
    attributes: ["ashe_agent.validation.attempt", "ashe_agent.validation.result"],
  },
  "ashe_agent.timelines_check": { description: "Checking a session's secondary timelines against its current generation.", attributes: ["error.type"] },
  "ashe_agent.timelines_publish": { description: "Publishing a session's next secondary timelines generation.", attributes: ["error.type"] },
  "ashe_agent.snapshot": { description: "Reading a session's research and secondary timeline files for a turn's snapshot.", attributes: ["error.type"] },
  "ashe_agent.restore": { description: "Completing a rewind's pending restore of research and secondary timeline files.", attributes: ["error.type"] },
  "ashe_agent.content_retention": {
    description: "Retaining one tool result as a history-owned reference.",
    attributes: ["ashe_agent.content.operation", "ashe_agent.content.outcome", "ashe_agent.content.capture_loss", "error.type"],
  },
  "ashe_agent.content_upload": {
    description: "Staging, appending, or finalizing one attachment upload.",
    attributes: ["ashe_agent.content.operation", "ashe_agent.content.outcome", "error.type"],
  },
  "ashe_agent.media_projection": {
    description: "Projecting one retained attachment for a model's explicit capabilities.",
    attributes: ["ashe_agent.media.route", "ashe_agent.content.outcome", "error.type"],
  },
  "ashe_agent.conversion": {
    description: "One bounded PDF or image conversion worker job.",
    attributes: ["ashe_agent.conversion.outcome", "error.type"],
  },
  "ashe_agent.communication": {
    description: "One direct session communication operation.",
    attributes: ["ashe_agent.communication.action", "error.type"],
  },
  "ashe_agent.title_generation": {
    description: "One background auxiliary call generating or updating a session display title.",
    attributes: ["ashe_agent.model", "error.type"],
  },
  "ashe_agent.agent_db.operation": {
    description: "One named agent SQLite database operation.",
    attributes: ["ashe_agent.agent_db.operation", "error.type"],
  },
  "ashe_agent.client.operation": {
    description: "One Harness-Client title/tool registration, notification, or content store operation.",
    attributes: ["ashe_agent.client.operation", "ashe_agent.client.outcome", "error.type"],
  },
  "ashe_agent.client.tool_invocation": {
    description: "One dispatched Harness-Client registered tool invocation.",
    attributes: ["ashe_agent.tool", "ashe_agent.client.outcome", "error.type"],
  },
  "ashe_agent.memory.coherence": {
    description: "One background shared-memory coherence verification run.",
    attributes: [
      "ashe_agent.model",
      "ashe_agent.memory.coherence.trigger",
      "ashe_agent.memory.coherence.outcome",
      "error.type",
    ],
  },
  "ashe_agent.relay.connect": {
    description: "One outbound relay connection and handshake attempt.",
    attributes: ["ashe_agent.relay.connect.outcome", "error.type"],
  },
  "ashe_agent.relay.http": {
    description: "One virtual HTTP GET dispatched through the outbound relay tunnel.",
    attributes: ["ashe_agent.relay.http.route", "ashe_agent.relay.http.outcome", "error.type"],
  },
} as const satisfies Record<string, { description: string; attributes: ReadonlyArray<AttributeName> }>

export const METRICS = {
  "ashe_agent.turn.duration": { kind: "histogram", unit: "s", description: "Turn duration.", attributes: ["ashe_agent.model", "ashe_agent.turn.status"] },
  "ashe_agent.model_call.duration": { kind: "histogram", unit: "s", description: "Model call duration.", attributes: ["ashe_agent.model", "error.type"] },
  "ashe_agent.tool_call.duration": {
    kind: "histogram",
    unit: "s",
    description: "Tool call duration.",
    attributes: ["ashe_agent.tool", "ashe_agent.tool.outcome", "ashe_agent.tool.in_program", "ashe_agent.tool.timed_out"],
  },
  "ashe_agent.action.duration": {
    kind: "histogram",
    unit: "s",
    description: "Client action duration, from assignment to settlement.",
    attributes: ["ashe_agent.action.name", "ashe_agent.action.outcome"],
  },
  "ashe_agent.clearing.freed": {
    kind: "histogram",
    unit: "{token}",
    description: "Estimated tokens one clearing freed.",
    attributes: ["ashe_agent.clearing.attempt"],
  },
  "ashe_agent.checkpoint_window.size": {
    kind: "histogram",
    unit: "{token}",
    description: "Estimated size of each built checkpoint window: its harness instructions and seed.",
    attributes: ["ashe_agent.checkpoint_window.cause"],
  },
  "ashe_agent.validation.failures": {
    kind: "counter",
    unit: "{validation}",
    description: "Failed validations during ContextManagement.",
    attributes: ["ashe_agent.validation.attempt"],
  },
  "ashe_agent.conversion.duration": {
    kind: "histogram",
    unit: "s",
    description: "Duration of one bounded PDF or image conversion worker job.",
    attributes: ["ashe_agent.conversion.outcome"],
  },
  "ashe_agent.agent_db.duration": {
    kind: "histogram",
    unit: "s",
    description: "Duration of one named agent SQLite database operation.",
    attributes: ["ashe_agent.agent_db.operation", "error.type"],
  },
  "ashe_agent.client.tool_invocation.duration": {
    kind: "histogram",
    unit: "s",
    description: "Duration of one dispatched Harness-Client registered tool invocation.",
    attributes: ["ashe_agent.tool", "ashe_agent.client.outcome"],
  },
  "ashe_agent.memory.coherence.duration": {
    kind: "histogram",
    unit: "s",
    description: "Duration of one background shared-memory coherence run.",
    attributes: ["ashe_agent.memory.coherence.trigger", "ashe_agent.memory.coherence.outcome"],
  },
  "ashe_agent.relay.connections": {
    kind: "counter",
    unit: "{attempt}",
    description: "Outbound relay connection and handshake attempts by outcome.",
    attributes: ["ashe_agent.relay.connect.outcome", "error.type"],
  },
  "ashe_agent.relay.streams": {
    kind: "counter",
    unit: "{stream}",
    description: "Multiplexed virtual relay stream lifecycle events.",
    attributes: ["ashe_agent.relay.stream.action"],
  },
  "ashe_agent.relay.http.requests": {
    kind: "counter",
    unit: "{request}",
    description: "Virtual relay HTTP dispatches by route template and outcome.",
    attributes: ["ashe_agent.relay.http.route", "ashe_agent.relay.http.outcome"],
  },
} as const satisfies Record<string, { kind: "histogram" | "counter"; unit: string; description: string; attributes: ReadonlyArray<AttributeName> }>

export const LOGS = {
  "ashe_agent.request.internal_error": { severity: "ERROR", description: "A protocol request failed with an internal error.", attributes: ["rpc.method", "error.type"] },
  "ashe_agent.mcp.unavailable": { severity: "WARN", description: "An MCP server failed to connect or was lost.", attributes: ["ashe_agent.mcp.server", "error.type"] },
  "ashe_agent.mcp.collision": {
    severity: "WARN",
    description: "MCP tools whose registered names collide, none registered.",
    attributes: ["ashe_agent.tool", "ashe_agent.mcp.collision.servers", "ashe_agent.mcp.collision.tools"],
  },
  "ashe_agent.subscription.suppressed": {
    severity: "WARN",
    description: "An automatic subscription delivery would reenter a session already visited by its causal root.",
    attributes: ["ashe_agent.subscription.suppression_reason"],
  },
  "ashe_agent.content.retention_failed": {
    severity: "WARN",
    description: "Full captured output could not be retained; the tool outcome is preserved with explicit loss.",
    attributes: ["ashe_agent.content.operation", "error.type"],
  },
  "ashe_agent.relay.rejected": {
    severity: "ERROR",
    description: "The relay hub permanently rejected the outbound tunnel; reconnects stopped.",
    attributes: ["error.type"],
  },
  "ashe_agent.relay.disconnected": {
    severity: "WARN",
    description: "The outbound relay tunnel closed or failed and will reconnect.",
    attributes: ["error.type"],
  },
  "ashe_agent.lifecycle.startup": {
    severity: "INFO",
    description: "Harness process startup signal emitted to the opt-in vendor OTLP channel.",
    attributes: ["os.type", "host.arch"],
  },
  "ashe_agent.lifecycle.crash": {
    severity: "ERROR",
    description: "Harness fatal crash signal emitted to the opt-in vendor OTLP channel.",
    attributes: ["os.type", "host.arch", "ashe_agent.crash.kind"],
  },
} as const satisfies Record<string, { severity: "ERROR" | "WARN" | "INFO"; description: string; attributes: ReadonlyArray<AttributeName> }>

export type SpanName = keyof typeof SPANS

export const harnessSignalSlice = {
  errorClasses: ERROR_CLASSES,
  attributes: ATTRIBUTES,
  spans: SPANS,
  metrics: METRICS,
  logs: LOGS,
} as const satisfies SignalSlice

const emitter = createSignalEmitter(harnessSignalSlice)

export const isErrorClass = emitter.isErrorClass
export const resetInstruments = emitter.resetInstruments
export const recordDuration = emitter.recordDuration
export const countOne = emitter.countOne
export const startSpan = emitter.startSpan
export const startLinkedRootSpan = emitter.startLinkedRootSpan
export const endSpan = emitter.endSpan
export const traced = emitter.traced
export const tracedAsync = emitter.tracedAsync
export const withSpan = emitter.withSpan
export const emitLog = emitter.emitLog
