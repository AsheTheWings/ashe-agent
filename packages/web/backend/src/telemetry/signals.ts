import { createSignalEmitter, SCOPE, type SignalSlice } from "@ashe-agent/platform/telemetry/signals"

export { SCOPE }

export const WEB_ERROR_CLASSES = [
  "not_found",
  "conflict",
  "invalid_input",
  "internal",
  "canceled",
  "artifact_bundle_failed",
  "artifact_bundle_timeout",
  "artifact_bundle_limit",
  "artifact_state_conflict",
  "artifact_network_denied",
  "artifact_rate_limited",
] as const

export type WebErrorClass = (typeof WEB_ERROR_CLASSES)[number]

export const WEB_OPERATIONS = [
  "sync",
  "renew",
  "command",
  "snapshot",
  "reconcile",
  "validate",
  "read",
  "filing",
  "save",
  "restore",
  "organization.set",
  "read.set",
  "file.manual",
  "undo",
] as const

export const WEB_OUTCOMES = [
  "ok",
  "confirmed",
  "rejected",
  "uncertain",
  "unavailable",
  "unauthenticated",
  "unauthorized",
  "expired",
  "binding",
  "unsupported_version",
  "stale",
  "conflict",
  "not_found",
  "invalid",
  "internal",
] as const

export const WEB_ERROR_TYPES = ["component_error", "render_error", "content_error"] as const

export const ARTIFACT_BUNDLE_OUTCOMES = [
  "success",
  "invalid",
  "compile",
  "limit",
  "timeout",
  "output",
  "queue",
  "canceled",
  "unsupported",
  "failed",
] as const

export const ARTIFACT_OPERATIONS = [
  "create",
  "update",
  "get",
  "list",
  "link",
  "unlink",
  "delete",
  "window",
  "state",
  "interact",
  "event",
  "network_permission",
] as const

export const WEB_ATTRIBUTES = {
  "error.type": { type: "string", values: WEB_ERROR_CLASSES, description: "The error class of a failed operation." },
  "ashe_agent.artifact.operation": {
    type: "string",
    values: ARTIFACT_OPERATIONS,
    description: "The artifact lifecycle, state, window, or interaction operation.",
  },
  "ashe_agent.artifact.bundle.outcome": {
    type: "string",
    values: ARTIFACT_BUNDLE_OUTCOMES,
    description: "How a bounded artifact compiler worker job ended.",
  },
  "ashe_agent.artifact.kind": {
    type: "string",
    values: ["app"] as const,
    description: "The kind of interactive artifact operated on.",
  },
  "ashe_agent.artifact.source": {
    type: "string",
    values: ["custom", "builtin"] as const,
    description: "Whether the interactive artifact is custom TSX or built-in.",
  },
  "web.operation": {
    type: "string",
    values: WEB_OPERATIONS,
    description: "A built-in web operation: sync, renew, command, snapshot, reconcile, validate, read, filing, save, restore, or organization command.",
  },
  "web.outcome": {
    type: "string",
    values: WEB_OUTCOMES,
    description: "The bounded outcome class of a built-in web operation.",
  },
  "web.view": {
    type: "string",
    values: ["chat", "session", "window-snapshots"] as const,
    description: "The selected built-in web view.",
  },
  "web.error_type": {
    type: "string",
    values: WEB_ERROR_TYPES,
    description: "A bounded renderer or content failure class.",
  },
  "web.revision_gap": { type: "boolean", description: "Whether a web-state update required snapshot reconciliation." },
  "web.queue_depth": { type: "int", description: "The bounded number of queued browser diagnostics." },
  "web.protocol_version": { type: "int", description: "The built-in web-state protocol version." },
} as const

export const WEB_SPANS = {
  "ashe_agent.artifact.bundle": {
    description: "One bounded custom artifact TSX compilation worker job.",
    attributes: ["ashe_agent.artifact.bundle.outcome", "error.type"],
  },
  "ashe_agent.artifact.operation": {
    description: "One artifact lifecycle, state, window, or wake-up event operation.",
    attributes: ["ashe_agent.artifact.operation", "ashe_agent.artifact.kind", "ashe_agent.artifact.source", "error.type"],
  },
} as const

export const WEB_METRICS = {
  "ashe_agent.artifact.bundle.duration": {
    kind: "histogram",
    unit: "s",
    description: "Duration of one bounded custom artifact TSX compilation worker job.",
    attributes: ["ashe_agent.artifact.bundle.outcome"],
  },
} as const

export const WEB_LOGS = {
  "web.sync": {
    severity: "INFO",
    description: "A built-in web synchronization operation completed or failed.",
    attributes: ["web.operation", "web.outcome", "web.revision_gap", "web.protocol_version"],
  },
  "web.interaction": {
    severity: "INFO",
    description: "A built-in web composer, history, or attention interaction completed or failed.",
    attributes: ["web.operation", "web.outcome", "web.view"],
  },
  "web.render_failure": {
    severity: "WARN",
    description: "A typed web renderer failed and its block used the generic fallback.",
    attributes: ["web.error_type", "web.view"],
  },
  "web.draft": {
    severity: "WARN",
    description: "A browser draft operation could not persist or restore its local state.",
    attributes: ["web.operation", "web.outcome"],
  },
  "web.auth": {
    severity: "INFO",
    description: "A built-in web credential validation or same-socket renewal completed.",
    attributes: ["web.operation", "web.outcome"],
  },
} as const

export const webSignalSlice = {
  errorClasses: WEB_ERROR_CLASSES,
  attributes: WEB_ATTRIBUTES,
  spans: WEB_SPANS,
  metrics: WEB_METRICS,
  logs: WEB_LOGS,
} as const satisfies SignalSlice

const emitter = createSignalEmitter(webSignalSlice)

export const startSpan = emitter.startSpan
export const endSpan = emitter.endSpan
export const recordDuration = emitter.recordDuration
