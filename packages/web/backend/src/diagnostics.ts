import { logs, SeverityNumber } from "@opentelemetry/api-logs"
import { SCOPE, WEB_ATTRIBUTES, WEB_LOGS } from "./telemetry/signals.ts"
import type { DiagnosticRecord } from "@ashe-agent/web-shared/web-state"

export const diagnosticNames = ["web.sync", "web.interaction", "web.render_failure", "web.draft", "web.auth"] as const
export type DiagnosticName = (typeof diagnosticNames)[number]

export const diagnosticAttributes: Readonly<Record<DiagnosticName, ReadonlyArray<string>>> = {
  "web.sync": ["web.operation", "web.outcome", "web.revision_gap", "web.protocol_version"],
  "web.interaction": ["web.operation", "web.outcome", "web.view"],
  "web.render_failure": ["web.error_type", "web.view"],
  "web.draft": ["web.operation", "web.outcome"],
  "web.auth": ["web.operation", "web.outcome"],
}

export class DiagnosticError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DiagnosticError"
  }
}

const NANO_TIMESTAMP = /^\d{1,20}$/

const validAttribute = (key: string, item: unknown): item is string | number | boolean => {
  const spec = (WEB_ATTRIBUTES as Record<string, { readonly type: string; readonly values?: ReadonlyArray<string> }>)[key]
  if (spec === undefined) return false
  if (spec.type === "boolean") return typeof item === "boolean"
  if (spec.type === "int") {
    if (typeof item !== "number" || !Number.isSafeInteger(item)) return false
    return key === "web.protocol_version" ? item >= 1 : item >= 0
  }
  if (spec.type === "string") {
    if (typeof item !== "string") return false
    return spec.values === undefined || spec.values.includes(item)
  }
  return false
}

/** Validates an allowlisted, bounded browser diagnostic batch against the signal catalog. */
export const parseDiagnostics = (body: unknown): ReadonlyArray<DiagnosticRecord> => {
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new DiagnosticError("the body must be an object")
  const records = (body as { records?: unknown }).records
  if (!Array.isArray(records)) throw new DiagnosticError("records must be an array")
  if (records.length === 0 || records.length > 100) throw new DiagnosticError("records must contain 1 to 100 entries")
  return records.map((record) => {
    if (record === null || typeof record !== "object" || Array.isArray(record)) throw new DiagnosticError("a record must be an object")
    const known = record as { name?: unknown; attributes?: unknown; timeUnixNano?: unknown; body?: unknown }
    if (typeof known.name !== "string" || !diagnosticNames.includes(known.name as DiagnosticName)) {
      throw new DiagnosticError("the signal name is not in the web catalog")
    }
    if (known.body !== undefined) throw new DiagnosticError("diagnostic bodies are not accepted")
    if (known.timeUnixNano !== undefined && (typeof known.timeUnixNano !== "string" || !NANO_TIMESTAMP.test(known.timeUnixNano))) {
      throw new DiagnosticError("timeUnixNano must be a non-negative integer string")
    }
    if (known.attributes === null || typeof known.attributes !== "object" || Array.isArray(known.attributes)) {
      throw new DiagnosticError("attributes must be an object")
    }
    const name = known.name as DiagnosticName
    const result: Record<string, string | number | boolean> = {}
    for (const [key, item] of Object.entries(known.attributes)) {
      if (!diagnosticAttributes[name].includes(key)) throw new DiagnosticError("an attribute is not allowed")
      if (!validAttribute(key, item)) throw new DiagnosticError("an attribute value is not allowed")
      result[key] = item
    }
    return { name, attributes: result, ...(known.timeUnixNano === undefined ? {} : { timeUnixNano: known.timeUnixNano }) }
  })
}

/** Emits only records that passed the catalog allowlist through the backend's OTel logger. */
export const exportDiagnostics = (records: ReadonlyArray<DiagnosticRecord>) => {
  const logger = logs.getLogger(SCOPE)
  for (const record of records) {
    const severity = WEB_LOGS[record.name as DiagnosticName].severity
    const attributes: Record<string, string | number | boolean> = { ...record.attributes }
    logger.emit({
      eventName: record.name,
      body: record.name,
      severityText: severity,
      severityNumber: SeverityNumber[severity],
      attributes,
      ...(record.timeUnixNano === undefined ? {} : { timestamp: Number(record.timeUnixNano) / 1_000_000 }),
    })
  }
}
