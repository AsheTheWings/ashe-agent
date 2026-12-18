import { describe, expect, test } from "bun:test"
import { win32 } from "node:path"
import { formatTelemetryStatus, isInsideDir } from "../src/cli-commands.ts"
import { resolveInputs } from "../src/inputs/resolve.ts"
import { senderOwner } from "../src/sessions/hub-helpers.ts"

describe("connection isolation, path containment, and telemetry input validation", () => {
  test("senderOwner isolates distinct remote connections with identical harnessRecordId", () => {
    const ownerA = senderOwner({ kind: "remote", connectionName: "hub-a", remoteId: "hr-42", label: "web" })
    const ownerB = senderOwner({ kind: "remote", connectionName: "hub-b", remoteId: "hr-42", label: "web" })
    expect(ownerA).toBe("remote:hub-a:hr-42")
    expect(ownerB).toBe("remote:hub-b:hr-42")
    expect(ownerA).not.toBe(ownerB)
  })

  test("isInsideDir rejects cross-drive Windows paths and parent traversal", () => {
    expect(isInsideDir("C:\\state\\secrets", "C:\\state\\secrets\\provider-a", win32)).toBe(true)
    expect(isInsideDir("C:\\state\\secrets", "D:\\other\\key", win32)).toBe(false)
    expect(isInsideDir("C:\\state\\secrets", "C:\\state\\secrets-other\\key", win32)).toBe(false)
    expect(isInsideDir("C:\\state\\secrets", "C:\\state\\key", win32)).toBe(false)
    expect(isInsideDir("/state/secrets", "/state/secrets/key")).toBe(true)
    expect(isInsideDir("/state/secrets", "/state/other")).toBe(false)
  })

  test("telemetry process resolves schema layers and formats effective status", () => {
    const devRes = resolveInputs("telemetry", {
      env: { ASHE_AGENT_PROFILE: "development", ASHE_AGENT_VENDOR_TELEMETRY_OPT_IN: "true" },
      dirs: { home: "/tmp", configHome: "/tmp/c", stateHome: "/tmp/s", cacheHome: "/tmp/x" },
      readFile: () => ({ kind: "absent" }),
    })
    expect(devRes.ok).toBe(true)
    if (devRes.ok) {
      expect(devRes.inputs.otlpEndpoint).toBe("http://127.0.0.1:4318")
      expect(devRes.inputs.vendorTelemetryOptIn).toBe(true)
      const rendered = formatTelemetryStatus({ ...devRes.inputs, vendorEndpoint: null })
      expect(rendered).toContain("operator otlp: http://127.0.0.1:4318")
      expect(rendered).toContain("vendor telemetry opt-in: enabled")
    }

    const noneRes = resolveInputs("telemetry", {
      env: {
        ASHE_AGENT_PROFILE: "production",
        OTEL_TRACES_EXPORTER: "none",
        OTEL_METRICS_EXPORTER: "none",
        OTEL_LOGS_EXPORTER: "none",
      },
      dirs: { home: "/tmp", configHome: "/tmp/c", stateHome: "/tmp/s", cacheHome: "/tmp/x" },
      readFile: () => ({ kind: "absent" }),
    })
    expect(noneRes.ok).toBe(true)
    if (noneRes.ok) {
      const rendered = formatTelemetryStatus({ ...noneRes.inputs, vendorEndpoint: "https://v.example" })
      expect(rendered).toContain("operator otlp: none")
      expect(rendered).toContain("vendor telemetry endpoint: https://v.example")
    }
  })

  test("fails closed when OTEL_*_EXPORTER is explicitly set to otlp without endpoint", () => {
    const failed = resolveInputs("serve", {
      env: {
        ASHE_AGENT_PROFILE: "production",
        ASHE_AGENT_PROVIDERS: JSON.stringify({
          p: {
            baseURL: "https://api.example.com/v1",
            apiKeyFile: "/tmp/k",
            models: { m: { limit: { context: 400_000 }, capabilities: { input: ["text"] } } },
          },
        }),
        ASHE_AGENT_DEFAULT_MODEL: "p/m",
        OTEL_TRACES_EXPORTER: "otlp",
      },
      dirs: { home: "/tmp", configHome: "/tmp/c", stateHome: "/tmp/s", cacheHome: "/tmp/x" },
      readFile: () => ({ kind: "absent" }),
    })
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      expect(failed.issues.some((i) => i.input === "OTEL_EXPORTER_OTLP_ENDPOINT")).toBe(true)
    }
  })
})
