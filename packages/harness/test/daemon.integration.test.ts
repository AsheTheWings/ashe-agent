import { describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import {
  decodeRelayFrame,
  decodeRelayPairRequest,
  PROTOCOL_VERSION,
  RELAY_CONNECT_PATH,
  RELAY_PAIR_PATH,
  type RelayFrame,
} from "@ashe-agent/protocol"
import { removeTree } from "../src/sessions/files.ts"
import { Client, CliRun, waitFor } from "./support/cli.ts"

describe("detached daemon lifecycle and hot-reloaded connections", () => {
  test("up, status, logs, live connect hot-reload without dropping local client, disconnect, restart, and down", async () => {
    const pairSecret = "daemon-e2e-pair-token"
    const connectorSecret = "daemon-e2e-connector-token"
    const frames: Array<RelayFrame> = []
    let closeCode: number | null = null

    const hub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request, server) {
        const url = new URL(request.url)
        if (url.pathname === RELAY_PAIR_PATH && request.method === "POST") {
          const decoded = decodeRelayPairRequest(await request.json())
          if (Result.isFailure(decoded) || decoded.success.pairToken !== pairSecret) {
            return new Response("unauthorized", { status: 401 })
          }
          return Response.json({
            connectorToken: connectorSecret,
            harnessRecordId: "hrec-daemon-1",
            relayUrl: `ws://127.0.0.1:${server.port}${RELAY_CONNECT_PATH}`,
          })
        }
        if (url.pathname === RELAY_CONNECT_PATH) {
          if (request.headers.get("authorization") !== `Bearer ${connectorSecret}`) {
            return new Response("unauthorized", { status: 401 })
          }
          if (server.upgrade(request)) return undefined
          return new Response("upgrade required", { status: 426 })
        }
        return new Response("not found", { status: 404 })
      },
      websocket: {
        message(ws, raw) {
          const decoded = decodeRelayFrame(JSON.parse(typeof raw === "string" ? raw : raw.toString()))
          if (Result.isFailure(decoded)) return
          frames.push(decoded.success)
          if (decoded.success.type === "relay.hello") {
            ws.send(
              JSON.stringify({
                type: "relay.welcome",
                harnessRecordId: "hrec-daemon-1",
                heartbeatIntervalMs: 30_000,
                maxFrameBytes: 2 * 1024 * 1024,
                maxConcurrentStreams: 16,
              }),
            )
          }
        },
        close(_ws, code) {
          closeCode = code
        },
      },
    })

    const run = new CliRun()
    const temp = mkdtempSync(join(tmpdir(), "ashe-daemon-pair-"))
    const pairFile = join(temp, "pair-token")
    writeFileSync(pairFile, pairSecret, { mode: 0o600 })
    chmodSync(pairFile, 0o600)
    let localClient: Client | null = null

    try {
      // `up` runs migrations automatically and starts detached daemon.
      const started = await run.run(["up"])
      expect(started.code).toBe(0)
      const listenUrl = started.stdout.trim()
      expect(listenUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/v1\/ws$/)

      // Second `up` is idempotent.
      const again = await run.run(["up"])
      expect(again.code).toBe(0)
      expect(again.stdout).toContain("already running")

      // `status` reports running daemon.
      const st1 = await run.run(["status"])
      expect(st1.code).toBe(0)
      expect(st1.stdout).toContain("daemon: running")
      expect(st1.stdout).toContain(listenUrl)

      // Open a local WebSocket session before hot-reloading remote connections.
      const tokenRes = await run.run(["token", "create", "local-test"])
      expect(tokenRes.code).toBe(0)
      const apiToken = tokenRes.stdout.trim()
      localClient = await Client.connect(listenUrl)
      const auth = await localClient.request("auth.authenticate", { token: apiToken, protocolVersion: PROTOCOL_VERSION })
      expect(auth.error).toBeUndefined()

      // `connect` pairs and hot-reloads the running daemon without dropping localClient.
      const conn = await run.run([
        "connect",
        `http://127.0.0.1:${hub.port}`,
        "--name",
        "hub-live",
        "--pair-token-file",
        pairFile,
      ])
      expect(conn.code).toBe(0)
      expect(conn.stdout).toContain("reloaded running daemon")

      await waitFor("hub receives relay.hello after hot-reload", () =>
        frames.find((frame) => frame.type === "relay.hello"),
      10_000)

      // Local client stayed connected across the hot-reload!
      const modelsRes = await localClient.request("models.list")
      expect(modelsRes.error).toBeUndefined()

      // `connection status` shows the live connection.
      const connStatus = await run.run(["connection", "status"])
      expect(connStatus.code).toBe(0)
      expect(connStatus.stdout).toContain("hub-live")
      expect(connStatus.stdout).toContain("connected")

      // `disconnect` hot-detaches the connection cleanly.
      const disc = await run.run(["disconnect", "hub-live"])
      expect(disc.code).toBe(0)
      await waitFor("hub tunnel closes with 1001 on disconnect", () => (closeCode === 1001 ? true : undefined), 10_000)

      // `logs` prints daemon lifecycle output.
      const logsRes = await run.run(["logs", "-n", "20"])
      expect(logsRes.code).toBe(0)
      expect(logsRes.stdout).toContain("ws://127.0.0.1:")

      // `down` stops daemon cleanly.
      const stopped = await run.run(["down"])
      expect(stopped.code).toBe(0)
      expect(stopped.stdout).toContain("stopped daemon")

      const stAfter = await run.run(["status"])
      expect(stAfter.code).toBe(0)
      expect(stAfter.stdout).toContain("daemon: stopped")
    } finally {
      localClient?.close()
      await run.run(["down"])
      await run.cleanup()
      removeTree(temp)
      hub.stop(true)
    }
  }, 30_000)
})
