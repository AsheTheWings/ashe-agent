import { expect, test } from "bun:test"
import { SeverityNumber } from "@opentelemetry/api-logs"
import { memoryTelemetry, offCatalogFor } from "@ashe-agent/platform/telemetry/testing"
import { DiagnosticError, diagnosticNames, exportDiagnostics, parseDiagnostics } from "../src/diagnostics.ts"
import { webSignalSlice } from "../src/telemetry/signals.ts"

test("web diagnostics expose catalog bodies, severities, and scope to the real log SDK", async () => {
  const telemetry = memoryTelemetry()
  try {
    exportDiagnostics(parseDiagnostics({
      records: diagnosticNames.map((name) => ({ name, attributes: {} })),
    }))
    const records = telemetry.logs()
    expect(records).toHaveLength(diagnosticNames.length)
    for (const record of records) {
      expect(record.instrumentationScope.name).toBe("ashe-agent")
      expect(record.body).toBe(record.eventName)
      const warning = record.eventName === "web.draft" || record.eventName === "web.render_failure"
      expect(record.severityText).toBe(warning ? "WARN" : "INFO")
      expect(record.severityNumber).toBe(warning ? SeverityNumber.WARN : SeverityNumber.INFO)
      expect(record.attributes).toEqual({})
    }
    expect(await offCatalogFor(telemetry, webSignalSlice)).toEqual([])
  } finally {
    await telemetry.stop()
  }
})

test("web diagnostics reject off-catalog attribute values, wrong types, and malformed timestamps", () => {
  expect(() => parseDiagnostics({ records: [{ name: "web.sync", attributes: { "web.operation": "arbitrary-text" } }] })).toThrow(DiagnosticError)
  expect(() => parseDiagnostics({ records: [{ name: "web.sync", attributes: { "web.revision_gap": "true" } }] })).toThrow(DiagnosticError)
  expect(() => parseDiagnostics({ records: [{ name: "web.sync", attributes: { "web.protocol_version": 0 } }] })).toThrow(DiagnosticError)
  expect(() => parseDiagnostics({ records: [{ name: "web.sync", attributes: {}, timeUnixNano: "not-a-number" }] })).toThrow(DiagnosticError)
  expect(() => parseDiagnostics({ records: [{ name: "web.render_failure", attributes: { "web.view": "checkpoint-window" } }] })).toThrow(DiagnosticError)
  expect(
    parseDiagnostics({
      records: [{ name: "web.render_failure", attributes: { "web.error_type": "component_error", "web.view": "window-snapshots" } }],
    }),
  ).toHaveLength(1)
  expect(
    parseDiagnostics({
      records: [{
        name: "web.sync",
        attributes: { "web.operation": "reconcile", "web.outcome": "ok", "web.revision_gap": true, "web.protocol_version": 1 },
        timeUnixNano: "1700000000000000000",
      }],
    }),
  ).toHaveLength(1)
})
