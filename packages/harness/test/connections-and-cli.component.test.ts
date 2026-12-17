import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { context, metrics, propagation, trace } from "@opentelemetry/api"
import { logs } from "@opentelemetry/api-logs"
import type { LogRecordExporter, ReadableLogRecord } from "@opentelemetry/sdk-logs"
import { Redacted, Result } from "effect"
import { readDiskFile } from "@ashe-agent/platform/inputs"
import { secretsDir } from "@ashe-agent/platform/secrets"
import { ConnectionManager } from "../src/relay/manager.ts"
import type { RelaySocket, RelaySocketFactory } from "../src/relay/client.ts"
import { openMigratedTestDatabase } from "./support/database.ts"
import {
  addProviderCommand,
  executeConnectConfig,
  executeDisconnectConfig,
  listConnectionsCommand,
  listProvidersCommand,
  removeProviderCommand,
  setDefaultModelCommand,
  setVendorTelemetryCommand,
} from "../src/cli-commands.ts"
import { resetInstruments } from "../src/telemetry/catalog.ts"
import { startTelemetry } from "../src/telemetry/sdk.ts"

const createFakeSocketFactory = () => {
  const created: Array<{ url: string; token: string; closed: boolean; sent: Array<string> }> = []
  const factory: RelaySocketFactory = (url, options) => {
    const rec = { url, token: options.headers.Authorization ?? "", closed: false, sent: [] as Array<string> }
    created.push(rec)
    const openListeners: Array<() => void> = []
    const socket: RelaySocket = {
      readyState: 1,
      bufferedAmount: 0,
      send(data) {
        rec.sent.push(data)
      },
      close() {
        rec.closed = true
      },
      onOpen(listener) {
        openListeners.push(listener)
        queueMicrotask(() => listener())
      },
      onMessage() {},
      onClose() {},
      onError() {},
    }
    return socket
  }
  return { created, factory }
}

describe("ConnectionManager multi-connection reconciliation", () => {
  test("reconciles multiple hubs without disrupting unchanged connections", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ashe-connmgr-"))
    const db = openMigratedTestDatabase(join(dir, "db.sqlite"))
    const fake = createFakeSocketFactory()
    const manager = new ConnectionManager({
      db,
      serverRevision: "rev-test",
      handlers: {},
      maxConcurrentStreams: 16,
      maxFrameBytes: 65_536,
      reconnectMaxMs: 5_000,
      connectSocket: fake.factory,
    })
    try {
      await manager.reconcile([
        { name: "hub-a", url: "wss://a.example/v1/relay/connect", token: Redacted.make("tok-a"), enabled: true },
        { name: "hub-b", url: "wss://b.example/v1/relay/connect", token: Redacted.make("tok-b"), enabled: true },
      ])
      expect(fake.created).toHaveLength(2)
      expect(manager.status().map((s) => s.name)).toEqual(["hub-a", "hub-b"])

      // Reconcile adding hub-c and updating hub-b token: hub-a must NOT be closed or recreated.
      await manager.reconcile([
        { name: "hub-a", url: "wss://a.example/v1/relay/connect", token: Redacted.make("tok-a"), enabled: true },
        { name: "hub-b", url: "wss://b.example/v1/relay/connect", token: Redacted.make("tok-b-new"), enabled: true },
        { name: "hub-c", url: "wss://c.example/v1/relay/connect", token: Redacted.make("tok-c"), enabled: false },
      ])
      expect(fake.created[0]!.closed).toBe(false) // hub-a untouched
      expect(fake.created[1]!.closed).toBe(true) // old hub-b stopped
      expect(fake.created).toHaveLength(3) // new hub-b started; disabled hub-c not started
      expect(manager.status().find((s) => s.name === "hub-c")?.status).toBe("disabled")
    } finally {
      await manager.stop()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("serializes concurrent reconcile calls and never creates clients after stop()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ashe-connrace-"))
    const db = openMigratedTestDatabase(join(dir, "db.sqlite"))
    const fake = createFakeSocketFactory()
    const manager = new ConnectionManager({
      db,
      serverRevision: "rev-test",
      handlers: {},
      maxConcurrentStreams: 16,
      maxFrameBytes: 65_536,
      reconnectMaxMs: 5_000,
      connectSocket: fake.factory,
    })
    try {
      await Promise.all([
        manager.reconcile([
          { name: "hub", url: "wss://a.example/v1/relay/connect", token: Redacted.make("tok-1"), enabled: true },
        ]),
        manager.reconcile([
          { name: "hub", url: "wss://b.example/v1/relay/connect", token: Redacted.make("tok-2"), enabled: true },
        ]),
      ])
      expect(manager.status()).toHaveLength(1)
      expect(manager.status()[0]?.url).toBe("wss://b.example/v1/relay/connect")

      const reconcilePromise = manager.reconcile([
        { name: "hub2", url: "wss://c.example/v1/relay/connect", token: Redacted.make("tok-3"), enabled: true },
      ])
      const stopPromise = manager.stop()
      await Promise.all([reconcilePromise, stopPromise])
      expect(manager.status()).toHaveLength(0)
      expect(fake.created.every((c) => c.closed)).toBe(true)
    } finally {
      await manager.stop()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("connect, disconnect, provider, and telemetry CLI helpers", () => {
  test("manages providers, defaultModel, telemetry opt-in, and connect/disconnect config and secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ashe-clicmd-"))
    const configPath = join(dir, "config.json")
    const stateDir = join(dir, "state")
    const keyFile = join(dir, "ext-key")
    writeFileSync(keyFile, "sk-ext-1", { mode: 0o600 })
    chmodSync(keyFile, 0o600)
    try {
      await addProviderCommand({
        configPath,
        stateDir,
        id: "openai",
        baseURL: "https://api.openai.com/v1",
        model: "gpt-4.1",
        apiKeyFile: keyFile,
      })
      await addProviderCommand({
        configPath,
        stateDir,
        id: "custom",
        baseURL: "https://llm.example.com/v1",
        model: "m1",
        apiKeyFile: keyFile,
      })
      expect(listProvidersCommand(configPath).defaultModel).toBe("openai/gpt-4.1")
      setDefaultModelCommand(configPath, "custom/m1")
      expect(listProvidersCommand(configPath).defaultModel).toBe("custom/m1")
      removeProviderCommand({ configPath, stateDir, id: "openai" })
      expect(listProvidersCommand(configPath).providers.map((p) => p.id)).toEqual(["custom"])

      setVendorTelemetryCommand(configPath, true)
      expect(JSON.parse(readFileSync(configPath, "utf8")).vendorTelemetryOptIn).toBe(true)
      setVendorTelemetryCommand(configPath, false)
      expect(JSON.parse(readFileSync(configPath, "utf8")).vendorTelemetryOptIn).toBe(false)

      // Connect via interactive masked TTY prompt and overwrite on re-pair.
      let tokenCounter = 0
      const mockFetch = (async () => {
        tokenCounter += 1
        return Response.json({
          connectorToken: `conn-tok-${tokenCounter}`,
          harnessRecordId: `hr-${tokenCounter}`,
          relayUrl: "wss://hub.example.com/v1/relay/connect",
        })
      }) as unknown as typeof globalThis.fetch

      const first = await executeConnectConfig({
        url: "https://hub.example.com",
        configPath,
        stateDir,
        profile: "production",
        harnessId: "hid-1",
        serverRevision: "rev-1",
        readFile: readDiskFile,
        fetch: mockFetch,
        io: {
          isTTY: true,
          ask: async () => "",
          askSecret: async () => "raa_pair_first",
          write: () => {},
        },
      })
      expect(Result.isSuccess(first)).toBe(true)
      if (!Result.isSuccess(first)) return
      expect(first.success.name).toBe("hub.example.com")
      expect(statSync(first.success.tokenFile).mode & 0o777).toBe(0o600)
      expect(readFileSync(first.success.tokenFile, "utf8")).toBe("conn-tok-1")
      expect(listConnectionsCommand(configPath)).toEqual([
        { name: "hub.example.com", url: "wss://hub.example.com/v1/relay/connect", enabled: true },
      ])

      // Re-pair same connection name replaces secret and entry cleanly.
      const second = await executeConnectConfig({
        url: "https://hub.example.com",
        name: "hub.example.com",
        configPath,
        stateDir,
        profile: "production",
        harnessId: "hid-1",
        serverRevision: "rev-1",
        readFile: readDiskFile,
        fetch: mockFetch,
        io: {
          isTTY: true,
          ask: async () => "",
          askSecret: async () => "raa_pair_second",
          write: () => {},
        },
      })
      expect(Result.isSuccess(second)).toBe(true)
      expect(readFileSync(first.success.tokenFile, "utf8")).toBe("conn-tok-2")

      // Non-TTY without --pair-token-file fails closed.
      const nonTty = await executeConnectConfig({
        url: "https://hub.example.com",
        configPath,
        stateDir,
        profile: "production",
        harnessId: "hid-1",
        serverRevision: "rev-1",
        readFile: readDiskFile,
        fetch: mockFetch,
        io: { isTTY: false, ask: async () => "", askSecret: async () => "", write: () => {} },
      })
      expect(Result.isFailure(nonTty)).toBe(true)

      // Disconnect removes config entry and deletes app-managed secret file.
      executeDisconnectConfig({ name: "hub.example.com", configPath, stateDir })
      expect(listConnectionsCommand(configPath)).toEqual([])
      expect(existsSync(first.success.tokenFile)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("addProviderCommand validates id and baseURL before prompting or writing secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ashe-addprov-"))
    const configPath = join(dir, "config.json")
    const stateDir = join(dir, "state")
    let secretAsked = false
    try {
      await expect(
        addProviderCommand({
          configPath,
          stateDir,
          id: "../../escape",
          baseURL: "https://api.example.com/v1",
          model: "m1",
          io: {
            isTTY: true,
            ask: async () => "",
            askSecret: async () => {
              secretAsked = true
              return "sk-should-not-write"
            },
            write: () => {},
          },
        }),
      ).rejects.toThrow("provider id")
      expect(secretAsked).toBe(false)
      expect(existsSync(secretsDir(stateDir))).toBe(false)

      await expect(
        addProviderCommand({
          configPath,
          stateDir,
          id: "goodid",
          baseURL: "ftp://invalid.example.com",
          model: "m1",
          io: {
            isTTY: true,
            ask: async () => "",
            askSecret: async () => {
              secretAsked = true
              return "sk-should-not-write"
            },
            write: () => {},
          },
        }),
      ).rejects.toThrow("valid http(s) URL")
      expect(secretAsked).toBe(false)
      expect(existsSync(secretsDir(stateDir))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("dual-channel OTLP telemetry", () => {
  test("stays dormant by default, exports minimal non-PII lifecycle logs when opted in, and silently drops failures", async () => {
    const exported: Array<ReadableLogRecord> = []
    const memoryExporter: LogRecordExporter = {
      export(records, cb) {
        exported.push(...records)
        cb({ code: 0 })
      },
      async forceFlush() {},
      async shutdown() {},
    }

    try {
      // Opt-in false -> vendor channel inactive even with exporter/endpoint.
      const off = startTelemetry({
        traces: "none",
        metrics: "none",
        logs: "none",
        endpoint: null,
        protocol: "http/protobuf",
        headers: Redacted.make({ Authorization: "Bearer operator-secret" }),
        serviceVersion: "1.2.3+abc",
        deploymentEnvironment: "production",
        vendorOptIn: false,
        vendorEndpoint: "https://telemetry.example.com",
        vendorLogExporter: memoryExporter,
      })
      expect(off.vendorActive).toBe(false)
      off.emitVendorLifecycle("startup")
      await off.shutdown()
      expect(exported).toHaveLength(0)

      // Opt-in true + endpoint/exporter -> emits only startup/crash with non-PII attributes.
      const on = startTelemetry({
        traces: "none",
        metrics: "none",
        logs: "none",
        endpoint: null,
        protocol: "http/protobuf",
        headers: Redacted.make({ Authorization: "Bearer operator-secret" }),
        serviceVersion: "1.2.3+abc",
        deploymentEnvironment: "production",
        vendorOptIn: true,
        vendorLogExporter: memoryExporter,
      })
      expect(on.vendorActive).toBe(true)
      on.emitVendorLifecycle("startup")
      on.emitVendorLifecycle("crash", "serve_failed")
      await on.shutdown()
      expect(exported.map((r) => r.eventName)).toEqual([
        "ashe_agent.lifecycle.startup",
        "ashe_agent.lifecycle.crash",
      ])
      expect(exported[0]?.resource.attributes["service.version"]).toBe("1.2.3+abc")
      expect(exported[0]?.attributes["os.type"]).toBe(process.platform)
      expect(exported[0]?.attributes["host.arch"]).toBe(process.arch)
      expect(exported[1]?.attributes["ashe_agent.crash.kind"]).toBe("serve_failed")
      expect(JSON.stringify(exported)).not.toContain("operator-secret")

      // Failing vendor exporter drops silently without throwing.
      const failingExporter: LogRecordExporter = {
        export() {
          throw new Error("simulated network failure")
        },
        async forceFlush() {},
        async shutdown() {
          throw new Error("shutdown failure")
        },
      }
      const tolerant = startTelemetry({
        traces: "none",
        metrics: "none",
        logs: "none",
        endpoint: null,
        protocol: "http/protobuf",
        headers: Redacted.make({}),
        serviceVersion: "1.2.3+abc",
        deploymentEnvironment: "production",
        vendorOptIn: true,
        vendorLogExporter: failingExporter,
      })
      tolerant.emitVendorLifecycle("startup")
      await expect(tolerant.shutdown()).resolves.toBeUndefined()
    } finally {
      trace.disable()
      context.disable()
      propagation.disable()
      metrics.disable()
      logs.disable()
      resetInstruments()
    }
  })
})
