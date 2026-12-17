import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Server, ServerWebSocket } from "bun"
import { describe, expect, test } from "bun:test"
import { Redacted } from "effect"
import {
  computeRelayHttpChunkBytes,
  decodeRelayFrame,
  decodeRelayPairRequest,
  PROTOCOL_VERSION,
  RELAY_CONNECT_PATH,
  RELAY_MIN_MAX_FRAME_BYTES,
  RELAY_PAIR_PATH,
  type RelayFrame,
  type RelayRejectionCode,
} from "@ashe-agent/protocol"
import { Result } from "effect"
import { removeTree } from "../src/sessions/files.ts"
import { databasePath } from "../src/store/database.ts"
import { harnessIdentity } from "../src/store/identity.ts"
import { openMigratedTestDatabase } from "./support/database.ts"
import { Client, waitFor } from "./support/cli.ts"
import { TestServer } from "./support/server.ts"

const HARNESS_MAIN = join(import.meta.dir, "..", "src", "main.ts")

interface HubPeer {
  readonly socket: ServerWebSocket<unknown>
  readonly authorization: string | null
  readonly frames: Array<RelayFrame>
  closeCode: number | null
  send(frame: RelayFrame): void
}

interface TestRelayHubOptions {
  readonly port?: number
  readonly expectedToken?: string
  readonly harnessRecordId?: string
  readonly maxFrameBytes?: number
  readonly maxConcurrentStreams?: number
  readonly heartbeatIntervalMs?: number
  readonly upgradeStatus?: number
  readonly rejectCode?: RelayRejectionCode
  readonly pairToken?: string
  readonly pairReturnedRelayUrl?: (port: number) => string
  readonly onFrame?: (peer: HubPeer, frame: RelayFrame) => void
}

class TestRelayHub {
  private server: Server<unknown>
  readonly port: number
  readonly peers: Array<HubPeer> = []
  readonly pairRequests: Array<{ pairToken: string; harnessId: string; serverRevision: string }> = []
  upgradeRefusals = 0
  upgradeStatus: number | undefined
  rejectCode: RelayRejectionCode | undefined

  constructor(private readonly options: TestRelayHubOptions = {}) {
    this.upgradeStatus = options.upgradeStatus
    this.rejectCode = options.rejectCode
    const self = this
    const bySocket = new Map<ServerWebSocket<unknown>, HubPeer>()
    const authHeaderBySocket = new WeakMap<object, string | null>()

    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: options.port ?? 0,
      async fetch(request, server) {
        const url = new URL(request.url)
        if (url.pathname === RELAY_PAIR_PATH && request.method === "POST") {
          const decoded = decodeRelayPairRequest(await request.json())
          if (Result.isFailure(decoded)) return new Response("bad request", { status: 400 })
          self.pairRequests.push({ ...decoded.success })
          if (options.pairToken !== undefined && decoded.success.pairToken !== options.pairToken) {
            return new Response("invalid pair token", { status: 401 })
          }
          const relayUrl =
            options.pairReturnedRelayUrl?.(self.port) ?? `ws://127.0.0.1:${self.port}${RELAY_CONNECT_PATH}`
          return Response.json({
            connectorToken: options.expectedToken ?? "issued-connector-token-01",
            harnessRecordId: options.harnessRecordId ?? "hrec-hub-1",
            relayUrl,
          })
        }
        if (url.pathname === RELAY_CONNECT_PATH) {
          if (self.upgradeStatus !== undefined) {
            self.upgradeRefusals += 1
            return new Response("refused", { status: self.upgradeStatus })
          }
          const auth = request.headers.get("authorization")
          if (options.expectedToken !== undefined && auth !== `Bearer ${options.expectedToken}`) {
            self.upgradeRefusals += 1
            return new Response("unauthorized", { status: 401 })
          }
          const data = { authorization: auth }
          if (server.upgrade(request, { data })) return undefined
          return new Response("upgrade required", { status: 426 })
        }
        return new Response("not found", { status: 404 })
      },
      websocket: {
        open(socket) {
          const data = socket.data as { authorization?: string | null } | undefined
          authHeaderBySocket.set(socket, data?.authorization ?? null)
          const peer: HubPeer = {
            socket,
            authorization: data?.authorization ?? null,
            frames: [],
            closeCode: null,
            send(frame) {
              socket.send(JSON.stringify(frame))
            },
          }
          bySocket.set(socket, peer)
          self.peers.push(peer)
        },
        message(socket, raw) {
          const peer = bySocket.get(socket)
          if (peer === undefined) return
          const decoded = decodeRelayFrame(JSON.parse(typeof raw === "string" ? raw : raw.toString()))
          if (Result.isFailure(decoded)) {
            socket.close(1008, "invalid frame from harness")
            return
          }
          peer.frames.push(decoded.success)
          options.onFrame?.(peer, decoded.success)
          if (decoded.success.type === "relay.hello") {
            if (self.rejectCode !== undefined) {
              peer.send({ type: "relay.rejected", code: self.rejectCode, message: "rejected by test hub" })
              socket.close(1008, self.rejectCode)
              return
            }
            peer.send({
              type: "relay.welcome",
              harnessRecordId: options.harnessRecordId ?? "hrec-hub-1",
              heartbeatIntervalMs: options.heartbeatIntervalMs ?? 30_000,
              maxFrameBytes: options.maxFrameBytes ?? 2 * 1024 * 1024,
              maxConcurrentStreams: options.maxConcurrentStreams ?? 64,
            })
          }
        },
        close(socket, code) {
          const peer = bySocket.get(socket)
          if (peer !== undefined) peer.closeCode = code
        },
      },
    })
    this.port = this.server.port!
  }

  get baseUrl() {
    return `http://127.0.0.1:${this.port}`
  }

  get wsUrl() {
    return `ws://127.0.0.1:${this.port}${RELAY_CONNECT_PATH}`
  }

  async stop() {
    await this.server.stop(true)
  }
}

const runHarnessCli = async (args: ReadonlyArray<string>, env: Record<string, string>) => {
  const proc = Bun.spawn([process.execPath, HARNESS_MAIN, ...args], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: env.HOME ?? tmpdir(),
      ASHE_AGENT_PROFILE: "development",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, exitCode }
}

const waitForStreamReply = async (peer: HubPeer, streamId: string, id: string) =>
  await waitFor(`stream ${streamId} reply ${id}`, () => {
    const found = peer.frames.find(
      (frame): frame is Extract<RelayFrame, { type: "relay.stream.data" }> =>
        frame.type === "relay.stream.data" &&
        frame.streamId === streamId &&
        (frame.payload as { id?: string })?.id === id,
    )
    return found?.payload as { id: string; result?: any; error?: any } | undefined
  })

describe("ashe-agent connect and disconnect CLI", () => {
  test(
    "validates permissions and TLS, exchanges pairing token, persists 0600 connector token in secrets/, updates config.json, and hides secrets",
    async () => {
    const dir = mkdtempSync(join(tmpdir(), "ashe-agent-connect-"))
    const stateDir = join(dir, "state")
    const configPath = join(dir, "config.json")
    const apiKeyFile = join(dir, "api-key")
    writeFileSync(apiKeyFile, "test-api-key", { mode: 0o600 })
    chmodSync(apiKeyFile, 0o600)
    writeFileSync(
      configPath,
      JSON.stringify({
        listenPort: 0,
        providers: {
          mock: {
            baseURL: "http://127.0.0.1:9999/v1",
            apiKeyFile,
            models: { m1: { limit: { context: 400_000 }, capabilities: { input: ["text"] } } },
          },
        },
        defaultModel: "mock/m1",
      }),
    )
    const dbPath = databasePath(stateDir)
    const pairSecret = "PAIR-SECRET-MARKER-111"
    const connectorSecret = "CONNECTOR-SECRET-MARKER-222"
    const hub = new TestRelayHub({ pairToken: pairSecret, expectedToken: connectorSecret, harnessRecordId: "hrec-pair-1" })
    const cliEnv = {
      ASHE_AGENT_STATE_DIR: stateDir,
      ASHE_AGENT_CONFIG_FILE: configPath,
      OTEL_TRACES_EXPORTER: "none",
      OTEL_METRICS_EXPORTER: "none",
      OTEL_LOGS_EXPORTER: "none",
    }
    try {
      const db = openMigratedTestDatabase(dbPath)
      const expectedHarnessId = harnessIdentity(db)
      db.close()

      const laxPairFile = join(dir, "pair-lax")
      writeFileSync(laxPairFile, pairSecret, { mode: 0o644 })
      chmodSync(laxPairFile, 0o644)
      const laxResult = await runHarnessCli(
        ["connect", hub.baseUrl, "--name", "local", "--pair-token-file", laxPairFile],
        cliEnv,
      )
      expect(laxResult.exitCode).toBe(2)
      expect(laxResult.stderr).not.toContain(pairSecret)

      const pairFile = join(dir, "pair-token")
      writeFileSync(pairFile, pairSecret, { mode: 0o600 })
      chmodSync(pairFile, 0o600)

      // Non-loopback http:// fails closed.
      const badTls = await runHarnessCli(
        ["connect", "http://relay.example.com", "--name", "bad", "--pair-token-file", pairFile],
        cliEnv,
      )
      expect(badTls.exitCode).toBe(2)

      // Successful connect writes <stateDir>/secrets/connection-local at mode 0600, updates config.json, and starts daemon.
      const ok = await runHarnessCli(
        ["connect", hub.baseUrl, "--name", "local", "--pair-token-file", pairFile],
        cliEnv,
      )
      expect(ok.exitCode).toBe(0)
      expect(ok.stdout).not.toContain(pairSecret)
      expect(ok.stdout).not.toContain(connectorSecret)
      expect(ok.stderr).not.toContain(pairSecret)
      expect(ok.stderr).not.toContain(connectorSecret)

      const storedTokenPath = join(stateDir, "secrets", "connection-local")
      expect(readFileSync(storedTokenPath, "utf8")).toBe(connectorSecret)
      expect(statSync(storedTokenPath).mode & 0o777).toBe(0o600)
      expect(hub.pairRequests).toHaveLength(1)
      expect(hub.pairRequests[0]!.harnessId).toBe(expectedHarnessId)
      const savedConfig = JSON.parse(readFileSync(configPath, "utf8")) as {
        connections?: Record<string, { url: string; tokenFile: string; enabled?: boolean }>
      }
      expect(savedConfig.connections?.local).toEqual({
        url: hub.wsUrl,
        tokenFile: storedTokenPath,
        enabled: true,
      })

      // Hub returning a non-loopback ws:// relayUrl fails closed.
      const unsafeHub = new TestRelayHub({
        pairToken: pairSecret,
        pairReturnedRelayUrl: () => "ws://remote.example.com/v1/relay/connect",
      })
      try {
        const unsafe = await runHarnessCli(
          ["connect", unsafeHub.baseUrl, "--name", "unsafe", "--pair-token-file", pairFile],
          cliEnv,
        )
        expect(unsafe.exitCode).toBe(1)
      } finally {
        await unsafeHub.stop()
      }

      // Disconnect removes connection from config.json and deletes app-managed secret file.
      const disc = await runHarnessCli(["disconnect", "local"], cliEnv)
      expect(disc.exitCode).toBe(0)
      const afterDisconnect = JSON.parse(readFileSync(configPath, "utf8")) as {
        connections?: Record<string, unknown>
      }
      expect(afterDisconnect.connections?.local).toBeUndefined()
    } finally {
      await runHarnessCli(["down"], cliEnv)
      await hub.stop()
      removeTree(dir)
    }
  },
    20_000,
  )
})

describe("RelayClient end-to-end against real loopback WebSocket hub", () => {
  test("multiplexes turns, relays staged uploads and chunked retained content, and supports mid-stream HTTP cancel", async () => {
    const token = "connector-e2e-token-1"
    let sentCancel = false
    const hub = new TestRelayHub({
      expectedToken: token,
      harnessRecordId: "hrec-e2e-1",
      maxFrameBytes: RELAY_MIN_MAX_FRAME_BYTES,
      onFrame(peer, frame) {
        if (!sentCancel && frame.type === "relay.http.chunk" && frame.requestId === "http-cancel" && frame.seq === 0) {
          sentCancel = true
          peer.send({ type: "relay.http.cancel", requestId: "http-cancel", reason: "client closed" })
        }
      },
    })
    const server = new TestServer(
      { shell: "allow" },
      {
        relay: {
          url: hub.wsUrl,
          token: Redacted.make(token),
          maxConcurrentStreams: 16,
          maxFrameBytes: 2 * 1024 * 1024,
          reconnectMaxMs: 200,
        },
      },
    )
    try {
      await server.start()
      const peer = await waitFor("hub accepted relay peer", () =>
        hub.peers.find((candidate) => candidate.frames.some((frame) => frame.type === "relay.hello")),
      )
      expect(peer.authorization).toBe(`Bearer ${token}`)

      // Open two concurrent virtual streams, create two sessions, subscribe, and run turns.
      peer.send({ type: "relay.stream.open", streamId: "stream-a", principalLabel: "user-a" })
      peer.send({
        type: "relay.stream.data",
        streamId: "stream-a",
        payload: { jsonrpc: "2.0", id: "ca", method: "session.create", params: {} },
      })
      peer.send({ type: "relay.stream.open", streamId: "stream-b", principalLabel: "user-b" })
      peer.send({
        type: "relay.stream.data",
        streamId: "stream-b",
        payload: { jsonrpc: "2.0", id: "cb", method: "session.create", params: {} },
      })

      const [replyA, replyB] = await Promise.all([
        waitForStreamReply(peer, "stream-a", "ca"),
        waitForStreamReply(peer, "stream-b", "cb"),
      ])
      const sessionA = replyA.result.session.id as string
      const sessionB = replyB.result.session.id as string
      expect(sessionA).not.toBe(sessionB)

      peer.send({
        type: "relay.stream.data",
        streamId: "stream-a",
        payload: { jsonrpc: "2.0", id: "sa", method: "session.subscribe", params: { sessionId: sessionA } },
      })
      peer.send({
        type: "relay.stream.data",
        streamId: "stream-b",
        payload: { jsonrpc: "2.0", id: "sb", method: "session.subscribe", params: { sessionId: sessionB } },
      })
      await Promise.all([waitForStreamReply(peer, "stream-a", "sa"), waitForStreamReply(peer, "stream-b", "sb")])

      peer.send({
        type: "relay.stream.data",
        streamId: "stream-a",
        payload: { jsonrpc: "2.0", id: "ma", method: "session.input", params: { sessionId: sessionA, text: "alpha" } },
      })
      peer.send({
        type: "relay.stream.data",
        streamId: "stream-b",
        payload: { jsonrpc: "2.0", id: "mb", method: "session.input", params: { sessionId: sessionB, text: "beta" } },
      })
      await Promise.all([waitForStreamReply(peer, "stream-a", "ma"), waitForStreamReply(peer, "stream-b", "mb")])
      server.script.release("alpha")
      server.script.release("beta")

      await waitFor("both relayed turns finish", () => {
        const events = (sid: string) =>
          peer.frames.filter(
            (frame): frame is Extract<RelayFrame, { type: "relay.stream.data" }> =>
              frame.type === "relay.stream.data" &&
              frame.streamId === sid &&
              (frame.payload as { method?: string })?.method === "session.event",
          )
        const aDone = events("stream-a").some((f) => (f.payload as { params?: { event?: { type?: string } } }).params?.event?.type === "RUN_FINISHED")
        const bDone = events("stream-b").some((f) => (f.payload as { params?: { event?: { type?: string } } }).params?.event?.type === "RUN_FINISHED")
        return aDone && bDone ? true : undefined
      })

      // Stage an upload on stream-a and download it over virtual HTTP GET (large enough to span >20 chunks for cancel).
      const uploadBytes = new Uint8Array(1_000_000)
      for (let i = 0; i < uploadBytes.length; i += 1) uploadBytes[i] = 65 + (i % 26)
      const uploadDigest = new Bun.CryptoHasher("sha256").update(uploadBytes).digest("hex")

      peer.send({
        type: "relay.stream.data",
        streamId: "stream-a",
        payload: {
          jsonrpc: "2.0",
          id: "u-create",
          method: "upload.create",
          params: {
            draftId: "draft-e2e",
            name: "sample.txt",
            mediaType: "text/plain",
            size: uploadBytes.byteLength,
          },
        },
      })
      const uploadCreated = await waitForStreamReply(peer, "stream-a", "u-create")
      const uploadId = uploadCreated.result.upload.uploadId as string

      // Append in 32 KiB chunks so every base64 relay frame stays below the 65536 negotiated frame ceiling.
      for (let offset = 0, part = 0; offset < uploadBytes.byteLength; offset += 32_768, part += 1) {
        const slice = uploadBytes.subarray(offset, Math.min(offset + 32_768, uploadBytes.byteLength))
        peer.send({
          type: "relay.stream.data",
          streamId: "stream-a",
          payload: {
            jsonrpc: "2.0",
            id: `u-app-${part}`,
            method: "upload.append",
            params: { uploadId, offset, data: Buffer.from(slice).toString("base64") },
          },
        })
        await waitForStreamReply(peer, "stream-a", `u-app-${part}`)
      }
      peer.send({
        type: "relay.stream.data",
        streamId: "stream-a",
        payload: {
          jsonrpc: "2.0",
          id: "u-fin",
          method: "upload.finalize",
          params: { uploadId, size: uploadBytes.byteLength, digest: uploadDigest },
        },
      })
      const uploadFinalized = await waitForStreamReply(peer, "stream-a", "u-fin")
      const attachmentId = uploadFinalized.result.upload.attachmentId as string
      expect(typeof attachmentId).toBe("string")

      // Relayed HTTP GET /v1/uploads/<uploadId>/content splits across chunks <= 46080 bytes and reassembles identically.
      peer.send({
        type: "relay.http.request",
        requestId: "http-staged",
        method: "GET",
        path: `/v1/uploads/${uploadId}/content`,
      })
      const uploadChunks = await waitFor("staged upload chunks complete", () => {
        const chunks = peer.frames.filter(
          (frame): frame is Extract<RelayFrame, { type: "relay.http.chunk" }> =>
            frame.type === "relay.http.chunk" && frame.requestId === "http-staged",
        )
        return chunks.some((c) => c.eof) ? chunks : undefined
      })
      const maxRawChunk = computeRelayHttpChunkBytes(RELAY_MIN_MAX_FRAME_BYTES)
      expect(uploadChunks.length).toBe(Math.ceil(uploadBytes.byteLength / maxRawChunk))
      const reassembledUpload = Buffer.concat(uploadChunks.map((c) => Buffer.from(c.dataBase64, "base64")))
      expect(Buffer.compare(reassembledUpload, Buffer.from(uploadBytes))).toBe(0)

      // Submit the finalized upload as a session attachment so it becomes retained session content, then download & cancel it.
      peer.send({
        type: "relay.stream.data",
        streamId: "stream-a",
        payload: {
          jsonrpc: "2.0",
          id: "m-attach",
          method: "session.input",
          params: {
            sessionId: sessionA,
            text: "with-retained-attachment",
            attachments: [
              {
                attachmentId,
                contentId: uploadDigest,
                representationId: uploadDigest,
                name: "sample.txt",
                mediaType: "text/plain",
                digest: uploadDigest,
              },
            ],
          },
        },
      })
      const attachedInput = await waitForStreamReply(peer, "stream-a", "m-attach")
      expect(attachedInput.error).toBeUndefined()
      server.script.release("with-retained-attachment")
      const retainedPath = `/v1/content/${sessionA}/${uploadDigest}/${attachedInput.result.inputId as string}`

      peer.send({ type: "relay.http.request", requestId: "http-retained", method: "GET", path: retainedPath })
      const retainedChunks = await waitFor("retained download complete", () => {
        const chunks = peer.frames.filter(
          (frame): frame is Extract<RelayFrame, { type: "relay.http.chunk" }> =>
            frame.type === "relay.http.chunk" && frame.requestId === "http-retained",
        )
        return chunks.some((c) => c.eof) ? chunks : undefined
      })
      expect(retainedChunks.length).toBe(Math.ceil(uploadBytes.byteLength / maxRawChunk))
      const reassembledRetained = Buffer.concat(retainedChunks.map((c) => Buffer.from(c.dataBase64, "base64")))
      expect(Buffer.compare(reassembledRetained, Buffer.from(uploadBytes))).toBe(0)

      // Mid-stream cancel sent immediately by the hub upon receiving seq 0 stops remaining chunks while tunnel stays open.
      peer.send({ type: "relay.http.request", requestId: "http-cancel", method: "GET", path: retainedPath })
      await waitFor("hub sent cancel after first chunk", () => (sentCancel ? true : undefined))

      // Verify tunnel still answers new requests cleanly after cancel.
      peer.send({ type: "relay.http.request", requestId: "http-after-cancel", method: "GET", path: "/v1/auth/identity" })
      await waitFor("identity after cancel", () =>
        peer.frames.find((frame) => frame.type === "relay.http.chunk" && frame.requestId === "http-after-cancel" && frame.eof),
      )
      const canceledChunks = peer.frames.filter(
        (frame): frame is Extract<RelayFrame, { type: "relay.http.chunk" }> =>
          frame.type === "relay.http.chunk" && frame.requestId === "http-cancel",
      )
      expect(canceledChunks.length).toBeGreaterThanOrEqual(1)
      expect(canceledChunks.length).toBeLessThan(retainedChunks.length)
      expect(canceledChunks.some((c) => c.eof)).toBe(false)

      // Clean stop closes tunnel with 1001.
      await server.stop()
      await waitFor("hub observes 1001 close", () => (peer.closeCode === 1001 ? true : undefined))
    } finally {
      await server.cleanup()
      await hub.stop()
    }
  })

  test("reconnects automatically after hub restart and stops permanently on revocation while loopback stays live", async () => {
    const token = "connector-e2e-token-2"
    let hub = new TestRelayHub({ expectedToken: token, harnessRecordId: "hrec-e2e-2" })
    const port = hub.port
    const server = new TestServer(
      { shell: "allow" },
      {
        relay: {
          url: hub.wsUrl,
          token: Redacted.make(token),
          maxConcurrentStreams: 16,
          maxFrameBytes: 2 * 1024 * 1024,
          reconnectMaxMs: 100,
        },
      },
    )
    try {
      const apiToken = server.token("local-cli")
      await server.start()
      await waitFor("initial connection to hub 1", () =>
        hub.peers.find((peer) => peer.frames.some((frame) => frame.type === "relay.hello")),
      )

      // Restart hub on the same port -> RelayClient reconnects automatically.
      await hub.stop()
      hub = new TestRelayHub({ port, expectedToken: token, harnessRecordId: "hrec-e2e-2" })
      const reconnected = await waitFor("reconnected peer on restarted hub", () =>
        hub.peers.find((peer) => peer.frames.some((frame) => frame.type === "relay.hello")),
      )
      reconnected.send({ type: "relay.stream.open", streamId: "s-after-restart", principalLabel: "tester" })
      reconnected.send({
        type: "relay.stream.data",
        streamId: "s-after-restart",
        payload: { jsonrpc: "2.0", id: "r-ok", method: "models.list", params: {} },
      })
      const reply = await waitForStreamReply(reconnected, "s-after-restart", "r-ok")
      expect(reply.result.models.length).toBeGreaterThan(0)

      // Revoke the tunnel mid-session -> RelayClient stops reconnecting while loopback /v1/ws keeps working!
      const peersBeforeRevoke = hub.peers.length
      reconnected.send({ type: "relay.rejected", code: "revoked", message: "revoked by owner" })
      await waitFor("revoked tunnel closes", () => (reconnected.closeCode === 1008 ? true : undefined))

      // Loopback API-token client continues serving normally despite relay revocation.
      const localClient = await Client.connect(server.url)
      try {
        const auth = await localClient.request("auth.authenticate", { token: apiToken, protocolVersion: PROTOCOL_VERSION })
        expect(auth.error).toBeUndefined()
        const models = await localClient.request("models.list")
        expect(models.error).toBeUndefined()
      } finally {
        localClient.close()
      }

      // No reconnect attempt arrived after permanent revocation.
      expect(hub.peers.length).toBe(peersBeforeRevoke)
    } finally {
      await server.cleanup()
      await hub.stop()
    }
  })

  test("stops reconnecting permanently on HTTP 401 upgrade refusal while loopback stays live", async () => {
    const hub = new TestRelayHub({ expectedToken: "expected-other-token", harnessRecordId: "hrec-401" })
    const server = new TestServer(
      { shell: "allow" },
      {
        relay: {
          url: hub.wsUrl,
          token: Redacted.make("wrong-connector-token"),
          maxConcurrentStreams: 16,
          maxFrameBytes: 2 * 1024 * 1024,
          reconnectMaxMs: 50,
        },
      },
    )
    try {
      const apiToken = server.token("local-cli-401")
      await server.start()
      await waitFor("hub observes 401 upgrade refusal", () => (hub.upgradeRefusals >= 1 ? true : undefined))

      // Loopback API-token serving remains healthy even when relay upgrade is refused with 401.
      const localClient = await Client.connect(server.url)
      try {
        const auth = await localClient.request("auth.authenticate", { token: apiToken, protocolVersion: PROTOCOL_VERSION })
        expect(auth.error).toBeUndefined()
      } finally {
        localClient.close()
      }
      expect(hub.upgradeRefusals).toBe(1)
      expect(hub.peers).toHaveLength(0)
    } finally {
      await server.cleanup()
      await hub.stop()
    }
  })
})
