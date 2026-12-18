import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Server, ServerWebSocket } from "bun"
import { describe, expect, test } from "bun:test"
import { Redacted, Result } from "effect"
import {
  computeRemoteHttpChunkBytes,
  decodeRemoteFrame,
  decodeRemotePairRequest,
  PROTOCOL_VERSION,
  REMOTE_CONNECT_PATH,
  REMOTE_MIN_MAX_FRAME_BYTES,
  REMOTE_PAIR_PATH,
  type RemoteFrame,
  type RemoteRejectionCode,
} from "@ashe-agent/protocol"
import { removeTree } from "../src/sessions/files.ts"
import { databasePath } from "../src/store/database.ts"
import { harnessIdentity } from "../src/store/identity.ts"
import { openMigratedTestDatabase } from "./support/database.ts"
import { Client, waitFor } from "./support/cli.ts"
import { TestServer } from "./support/server.ts"

const HARNESS_MAIN = join(import.meta.dir, "..", "src", "main.ts")

interface RemotePeer {
  readonly socket: ServerWebSocket<unknown>
  readonly authorization: string | null
  readonly frames: Array<RemoteFrame>
  closeCode: number | null
  send(frame: RemoteFrame): void
}

interface TestRemoteServerOptions {
  readonly port?: number
  readonly expectedToken?: string
  readonly harnessRecordId?: string
  readonly maxFrameBytes?: number
  readonly heartbeatIntervalMs?: number
  readonly upgradeStatus?: number
  readonly rejectCode?: RemoteRejectionCode
  readonly pairToken?: string
  readonly pairReturnedRemoteUrl?: (port: number) => string
  readonly onFrame?: (peer: RemotePeer, frame: RemoteFrame) => void
}

class TestRemoteServer {
  private server: Server<unknown>
  readonly port: number
  readonly peers: Array<RemotePeer> = []
  readonly pairRequests: Array<{ pairToken: string; harnessId: string; serverRevision: string }> = []
  upgradeRefusals = 0
  upgradeStatus: number | undefined
  rejectCode: RemoteRejectionCode | undefined

  constructor(private readonly options: TestRemoteServerOptions = {}) {
    this.upgradeStatus = options.upgradeStatus
    this.rejectCode = options.rejectCode
    const self = this
    const bySocket = new Map<ServerWebSocket<unknown>, RemotePeer>()

    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: options.port ?? 0,
      async fetch(request, server) {
        const url = new URL(request.url)
        if (url.pathname === REMOTE_PAIR_PATH && request.method === "POST") {
          const decoded = decodeRemotePairRequest(await request.json())
          if (Result.isFailure(decoded)) return new Response("bad request", { status: 400 })
          self.pairRequests.push({ ...decoded.success })
          if (options.pairToken !== undefined && decoded.success.pairToken !== options.pairToken) {
            return new Response("invalid pair token", { status: 401 })
          }
          const remoteUrl =
            options.pairReturnedRemoteUrl?.(self.port) ?? `ws://127.0.0.1:${self.port}${REMOTE_CONNECT_PATH}`
          return Response.json({
            connectorToken: options.expectedToken ?? "issued-connector-token-01",
            harnessRecordId: options.harnessRecordId ?? "hrec-hub-1",
            remoteUrl,
          })
        }
        if (url.pathname === REMOTE_CONNECT_PATH) {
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
          const peer: RemotePeer = {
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
          const decoded = decodeRemoteFrame(JSON.parse(typeof raw === "string" ? raw : raw.toString()))
          if (Result.isFailure(decoded)) {
            socket.close(1008, "invalid frame from harness")
            return
          }
          peer.frames.push(decoded.success)
          options.onFrame?.(peer, decoded.success)
          if (decoded.success.type === "remote.hello") {
            if (self.rejectCode !== undefined) {
              peer.send({ type: "remote.rejected", code: self.rejectCode, message: "rejected by test server" })
              socket.close(1008, self.rejectCode)
              return
            }
            peer.send({
              type: "remote.welcome",
              harnessRecordId: options.harnessRecordId ?? "hrec-hub-1",
              heartbeatIntervalMs: options.heartbeatIntervalMs ?? 30_000,
              maxFrameBytes: options.maxFrameBytes ?? 2 * 1024 * 1024,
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
    return `ws://127.0.0.1:${this.port}${REMOTE_CONNECT_PATH}`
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

const waitForRpcReply = async (peer: RemotePeer, id: string) =>
  await waitFor(`rpc reply ${id}`, () => {
    const found = peer.frames.find(
      (frame): frame is Extract<RemoteFrame, { type: "remote.rpc" }> =>
        frame.type === "remote.rpc" && (frame.payload as { id?: string })?.id === id,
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
      const hub = new TestRemoteServer({ pairToken: pairSecret, expectedToken: connectorSecret, harnessRecordId: "hrec-pair-1" })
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

        const badTls = await runHarnessCli(
          ["connect", "http://remote.example.com", "--name", "bad", "--pair-token-file", pairFile],
          cliEnv,
        )
        expect(badTls.exitCode).toBe(2)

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

        const unsafeHub = new TestRemoteServer({
          pairToken: pairSecret,
          pairReturnedRemoteUrl: () => "ws://remote.example.com/v1/remote/connect",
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

describe("RemoteClient end-to-end against real loopback WebSocket server", () => {
  test("drives multiple sessions over one remote.rpc client, streams staged uploads and retained content, and supports mid-stream HTTP cancel", async () => {
    const token = "connector-e2e-token-1"
    let sentCancel = false
    const hub = new TestRemoteServer({
      expectedToken: token,
      harnessRecordId: "hrec-e2e-1",
      maxFrameBytes: REMOTE_MIN_MAX_FRAME_BYTES,
      onFrame(peer, frame) {
        if (!sentCancel && frame.type === "remote.http.chunk" && frame.requestId === "http-cancel" && frame.seq === 0) {
          sentCancel = true
          peer.send({ type: "remote.http.cancel", requestId: "http-cancel", reason: "client closed" })
        }
      },
    })
    const server = new TestServer(
      { shell: "allow" },
      {
        relay: {
          url: hub.wsUrl,
          token: Redacted.make(token),
          maxFrameBytes: 2 * 1024 * 1024,
          reconnectMaxMs: 200,
        },
      },
    )
    try {
      await server.start()
      const peer = await waitFor("server accepted remote peer", () =>
        hub.peers.find((candidate) => candidate.frames.some((frame) => frame.type === "remote.hello")),
      )
      expect(peer.authorization).toBe(`Bearer ${token}`)

      peer.send({ type: "remote.rpc", payload: { jsonrpc: "2.0", id: "ca", method: "session.create", params: {} } })
      peer.send({ type: "remote.rpc", payload: { jsonrpc: "2.0", id: "cb", method: "session.create", params: {} } })

      const [replyA, replyB] = await Promise.all([waitForRpcReply(peer, "ca"), waitForRpcReply(peer, "cb")])
      const sessionA = replyA.result.session.id as string
      const sessionB = replyB.result.session.id as string
      expect(sessionA).not.toBe(sessionB)

      peer.send({ type: "remote.rpc", payload: { jsonrpc: "2.0", id: "sa", method: "session.subscribe", params: { sessionId: sessionA } } })
      peer.send({ type: "remote.rpc", payload: { jsonrpc: "2.0", id: "sb", method: "session.subscribe", params: { sessionId: sessionB } } })
      await Promise.all([waitForRpcReply(peer, "sa"), waitForRpcReply(peer, "sb")])

      peer.send({ type: "remote.rpc", payload: { jsonrpc: "2.0", id: "ma", method: "session.input", params: { sessionId: sessionA, text: "alpha" } } })
      peer.send({ type: "remote.rpc", payload: { jsonrpc: "2.0", id: "mb", method: "session.input", params: { sessionId: sessionB, text: "beta" } } })
      await Promise.all([waitForRpcReply(peer, "ma"), waitForRpcReply(peer, "mb")])
      server.script.release("alpha")
      server.script.release("beta")

      await waitFor("both turns finish", () => {
        const events = peer.frames.filter(
          (frame): frame is Extract<RemoteFrame, { type: "remote.rpc" }> =>
            frame.type === "remote.rpc" && (frame.payload as { method?: string })?.method === "session.event",
        )
        const aDone = events.some(
          (f) =>
            (f.payload as { params?: { sessionId?: string; event?: { type?: string } } }).params?.sessionId === sessionA &&
            (f.payload as { params?: { event?: { type?: string } } }).params?.event?.type === "TURN_FINISHED",
        )
        const bDone = events.some(
          (f) =>
            (f.payload as { params?: { sessionId?: string; event?: { type?: string } } }).params?.sessionId === sessionB &&
            (f.payload as { params?: { event?: { type?: string } } }).params?.event?.type === "TURN_FINISHED",
        )
        return aDone && bDone ? true : undefined
      })

      const uploadBytes = new Uint8Array(1_000_000)
      for (let i = 0; i < uploadBytes.length; i += 1) uploadBytes[i] = 65 + (i % 26)
      const uploadDigest = new Bun.CryptoHasher("sha256").update(uploadBytes).digest("hex")

      peer.send({
        type: "remote.rpc",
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
      const uploadCreated = await waitForRpcReply(peer, "u-create")
      const uploadId = uploadCreated.result.upload.uploadId as string

      for (let offset = 0, part = 0; offset < uploadBytes.byteLength; offset += 32_768, part += 1) {
        const slice = uploadBytes.subarray(offset, Math.min(offset + 32_768, uploadBytes.byteLength))
        peer.send({
          type: "remote.rpc",
          payload: {
            jsonrpc: "2.0",
            id: `u-app-${part}`,
            method: "upload.append",
            params: { uploadId, offset, data: Buffer.from(slice).toString("base64") },
          },
        })
        await waitForRpcReply(peer, `u-app-${part}`)
      }
      peer.send({
        type: "remote.rpc",
        payload: {
          jsonrpc: "2.0",
          id: "u-fin",
          method: "upload.finalize",
          params: { uploadId, size: uploadBytes.byteLength, digest: uploadDigest },
        },
      })
      const uploadFinalized = await waitForRpcReply(peer, "u-fin")
      const attachmentId = uploadFinalized.result.upload.attachmentId as string
      expect(typeof attachmentId).toBe("string")

      peer.send({
        type: "remote.http.request",
        requestId: "http-staged",
        method: "GET",
        path: `/v1/uploads/${uploadId}/content`,
      })
      const uploadChunks = await waitFor("staged upload chunks complete", () => {
        const chunks = peer.frames.filter(
          (frame): frame is Extract<RemoteFrame, { type: "remote.http.chunk" }> =>
            frame.type === "remote.http.chunk" && frame.requestId === "http-staged",
        )
        return chunks.some((c) => c.eof) ? chunks : undefined
      })
      const maxRawChunk = computeRemoteHttpChunkBytes(REMOTE_MIN_MAX_FRAME_BYTES)
      expect(uploadChunks.length).toBe(Math.ceil(uploadBytes.byteLength / maxRawChunk))
      const reassembledUpload = Buffer.concat(uploadChunks.map((c) => Buffer.from(c.dataBase64, "base64")))
      expect(Buffer.compare(reassembledUpload, Buffer.from(uploadBytes))).toBe(0)

      peer.send({
        type: "remote.rpc",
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
      const attachedInput = await waitForRpcReply(peer, "m-attach")
      expect(attachedInput.error).toBeUndefined()
      server.script.release("with-retained-attachment")
      const retainedPath = `/v1/content/${sessionA}/${uploadDigest}/${attachedInput.result.inputId as string}`

      peer.send({ type: "remote.http.request", requestId: "http-retained", method: "GET", path: retainedPath })
      const retainedChunks = await waitFor("retained download complete", () => {
        const chunks = peer.frames.filter(
          (frame): frame is Extract<RemoteFrame, { type: "remote.http.chunk" }> =>
            frame.type === "remote.http.chunk" && frame.requestId === "http-retained",
        )
        return chunks.some((c) => c.eof) ? chunks : undefined
      })
      expect(retainedChunks.length).toBe(Math.ceil(uploadBytes.byteLength / maxRawChunk))
      const reassembledRetained = Buffer.concat(retainedChunks.map((c) => Buffer.from(c.dataBase64, "base64")))
      expect(Buffer.compare(reassembledRetained, Buffer.from(uploadBytes))).toBe(0)

      peer.send({ type: "remote.http.request", requestId: "http-cancel", method: "GET", path: retainedPath })
      await waitFor("server sent cancel after first chunk", () => (sentCancel ? true : undefined))

      peer.send({ type: "remote.http.request", requestId: "http-after-cancel", method: "GET", path: "/v1/auth/identity" })
      await waitFor("identity after cancel", () =>
        peer.frames.find((frame) => frame.type === "remote.http.chunk" && frame.requestId === "http-after-cancel" && frame.eof),
      )
      const canceledChunks = peer.frames.filter(
        (frame): frame is Extract<RemoteFrame, { type: "remote.http.chunk" }> =>
          frame.type === "remote.http.chunk" && frame.requestId === "http-cancel",
      )
      expect(canceledChunks.length).toBeGreaterThanOrEqual(1)
      expect(canceledChunks.length).toBeLessThan(retainedChunks.length)
      expect(canceledChunks.some((c) => c.eof)).toBe(false)

      await server.stop()
      await waitFor("server observes 1001 close", () => (peer.closeCode === 1001 ? true : undefined))
    } finally {
      await server.cleanup()
      await hub.stop()
    }
  })

  test("reconnects automatically after server restart and stops permanently on revocation while loopback stays live", async () => {
    const token = "connector-e2e-token-2"
    let hub = new TestRemoteServer({ expectedToken: token, harnessRecordId: "hrec-e2e-2" })
    const port = hub.port
    const server = new TestServer(
      { shell: "allow" },
      {
        relay: {
          url: hub.wsUrl,
          token: Redacted.make(token),
          maxFrameBytes: 2 * 1024 * 1024,
          reconnectMaxMs: 100,
        },
      },
    )
    try {
      const apiToken = server.token("local-cli")
      await server.start()
      await waitFor("initial connection to server 1", () =>
        hub.peers.find((peer) => peer.frames.some((frame) => frame.type === "remote.hello")),
      )

      await hub.stop()
      hub = new TestRemoteServer({ port, expectedToken: token, harnessRecordId: "hrec-e2e-2" })
      const reconnected = await waitFor("reconnected peer on restarted server", () =>
        hub.peers.find((peer) => peer.frames.some((frame) => frame.type === "remote.hello")),
      )
      reconnected.send({
        type: "remote.rpc",
        payload: { jsonrpc: "2.0", id: "r-ok", method: "models.list", params: {} },
      })
      const reply = await waitForRpcReply(reconnected, "r-ok")
      expect(reply.result.models.length).toBeGreaterThan(0)

      const peersBeforeRevoke = hub.peers.length
      reconnected.send({ type: "remote.rejected", code: "revoked", message: "revoked by owner" })
      await waitFor("revoked connection closes", () => (reconnected.closeCode === 1008 ? true : undefined))

      const localClient = await Client.connect(server.url)
      try {
        const auth = await localClient.request("auth.authenticate", { token: apiToken, protocolVersion: PROTOCOL_VERSION })
        expect(auth.error).toBeUndefined()
        const models = await localClient.request("models.list")
        expect(models.error).toBeUndefined()
      } finally {
        localClient.close()
      }

      expect(hub.peers.length).toBe(peersBeforeRevoke)
    } finally {
      await server.cleanup()
      await hub.stop()
    }
  })

  test("stops reconnecting permanently on HTTP 401 upgrade refusal while loopback stays live", async () => {
    const hub = new TestRemoteServer({ expectedToken: "expected-other-token", harnessRecordId: "hrec-401" })
    const server = new TestServer(
      { shell: "allow" },
      {
        relay: {
          url: hub.wsUrl,
          token: Redacted.make("wrong-connector-token"),
          maxFrameBytes: 2 * 1024 * 1024,
          reconnectMaxMs: 50,
        },
      },
    )
    try {
      const apiToken = server.token("local-cli-401")
      await server.start()
      await waitFor("server observes 401 upgrade refusal", () => (hub.upgradeRefusals >= 1 ? true : undefined))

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
