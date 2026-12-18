import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeProtectedSecret } from "@ashe-agent/platform/secrets"
import {
  callControlRpc,
  ControlRpcError,
  controlEndpointFor,
  daemonControlTokenPath,
  reloadDaemonConnections,
  startControlServer,
} from "../src/daemon/index.ts"

describe("local daemon control IPC", () => {
  test("serves owner-only 0700 state dir + 0600 Unix socket and enforces per-daemon authToken", async () => {
    const root = mkdtempSync(join(tmpdir(), "ashe-ipc-"))
    const stateDir = join(root, "state")
    const endpoint = controlEndpointFor(stateDir, "linux")
    const authToken = "a".repeat(64)
    let stopped = false
    let reloaded = false
    let statusCalls = 0
    const server = await startControlServer({
      endpoint,
      authToken,
      handlers: {
        status: () => {
          statusCalls += 1
          return {
            pid: process.pid,
            startedAt: 1000,
            uptimeMs: 500,
            listenUrl: "ws://127.0.0.1:7430/v1/ws",
            controlEndpoint: endpoint,
            revision: "abc123",
            profile: "production",
            connections: [],
          }
        },
        stop: () => {
          stopped = true
          return { stopping: true }
        },
        reloadConnections: () => {
          reloaded = true
          return {
            connections: [
              {
                name: "hub",
                url: "wss://hub.example/v1/remote/connect",
                enabled: true,
                status: "connected",
                rejectionCode: null,
                activeStreams: 1,
                activeHttp: 0,
                reconnectAttempts: 0,
              },
            ],
          }
        },
      },
    })
    try {
      expect(statSync(stateDir).mode & 0o777).toBe(0o700)
      expect(statSync(endpoint).mode & 0o777).toBe(0o600)

      // Unauthorized requests (empty or wrong token) are rejected without invoking handlers.
      await expect(callControlRpc(endpoint, "daemon.status", "")).rejects.toThrow("unauthorized")
      await expect(callControlRpc(endpoint, "daemon.stop", "wrong-token")).rejects.toThrow("unauthorized")
      expect(statusCalls).toBe(0)
      expect(stopped).toBe(false)

      const status = await callControlRpc<{ pid: number; listenUrl: string }>(endpoint, "daemon.status", authToken)
      expect(status.pid).toBe(process.pid)
      expect(status.listenUrl).toBe("ws://127.0.0.1:7430/v1/ws")

      const rel = await callControlRpc<{ connections: ReadonlyArray<{ name: string }> }>(
        endpoint,
        "daemon.connections.reload",
        authToken,
      )
      expect(reloaded).toBe(true)
      expect(rel.connections[0]?.name).toBe("hub")

      const stopRes = await callControlRpc<{ stopping: true }>(endpoint, "daemon.stop", authToken)
      expect(stopped).toBe(true)
      expect(stopRes.stopping).toBe(true)
    } finally {
      await server.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("reloadDaemonConnections returns null when unreachable and throws ControlRpcError on RPC rejection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ashe-ipc-err-"))
    const endpoint = controlEndpointFor(dir, "linux")
    const authToken = "b".repeat(64)
    try {
      expect(await reloadDaemonConnections(dir)).toBeNull()
      writeProtectedSecret(daemonControlTokenPath(dir), authToken)
      const server = await startControlServer({
        endpoint,
        authToken,
        handlers: {
          status: () => ({
            pid: process.pid,
            startedAt: 1000,
            uptimeMs: 100,
            listenUrl: "ws://127.0.0.1:7430/v1/ws",
            controlEndpoint: endpoint,
            revision: "rev",
            profile: "production",
            connections: [],
          }),
          stop: () => ({ stopping: true }),
          reloadConnections: () => {
            throw new Error("invalid config key")
          },
        },
      })
      try {
        await expect(reloadDaemonConnections(dir)).rejects.toThrow(ControlRpcError)
      } finally {
        await server.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
