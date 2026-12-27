import { afterAll, describe, expect, test } from "bun:test"
import { Redacted } from "effect"
import {
  PROTOCOL_VERSION,
  PROTOCOL_VERSIONS,
  REMOTE_MAX_CONCURRENT_HTTP,
  REMOTE_MAX_TUNNEL_OUTBOUND_BYTES,
  REMOTE_MIN_MAX_FRAME_BYTES,
  REMOTE_PROTOCOL_VERSION,
  type RemoteFrame,
} from "@ashe-agent/protocol"
import {
  RemoteClient,
  type RemoteClientOptions,
  type RemoteSocket,
  type RemoteSocketCloseEvent,
  type RemoteSocketErrorEvent,
} from "../src/remote/client.ts"
import { dispatchAuthorizedGet, HARNESS_CAPABILITIES } from "../src/server/websocket.ts"
import { sessionHandlers } from "../src/sessions/handlers.ts"
import { senderOwner } from "../src/sessions/hub-helpers.ts"
import { harnessIdentity } from "../src/store/identity.ts"
import { AgentHarness } from "./support/agent.ts"
import { waitFor } from "./support/cli.ts"
import { exportedText, memoryTelemetry, offCatalog } from "./support/telemetry.ts"

const telemetry = memoryTelemetry()
afterAll(() => telemetry.stop())

class FakeRemoteSocket implements RemoteSocket {
  readyState: number = WebSocket.CONNECTING
  bufferedAmount = 0
  readonly sent: Array<string> = []
  closedWith: { readonly code?: number; readonly reason?: string } | null = null

  private openListeners: Array<() => void> = []
  private messageListeners: Array<(data: string | Uint8Array | ArrayBuffer) => void> = []
  private closeListeners: Array<(event: RemoteSocketCloseEvent) => void> = []
  private errorListeners: Array<(event: RemoteSocketErrorEvent) => void> = []

  constructor(
    readonly url: string,
    readonly headers: Readonly<Record<string, string>>,
  ) {}

  send(data: string): void {
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === WebSocket.CLOSED) return
    this.readyState = WebSocket.CLOSED
    this.closedWith = {
      ...(code === undefined ? {} : { code }),
      ...(reason === undefined ? {} : { reason }),
    }
    const event = { code: code ?? 1000, reason: reason ?? "" }
    for (const listener of this.closeListeners) listener(event)
  }

  onOpen(listener: () => void): void {
    this.openListeners.push(listener)
  }

  onMessage(listener: (data: string | Uint8Array | ArrayBuffer) => void): void {
    this.messageListeners.push(listener)
  }

  onClose(listener: (event: RemoteSocketCloseEvent) => void): void {
    this.closeListeners.push(listener)
  }

  onError(listener: (event: RemoteSocketErrorEvent) => void): void {
    this.errorListeners.push(listener)
  }

  emitOpen(): void {
    this.readyState = WebSocket.OPEN
    for (const listener of this.openListeners) listener()
  }

  emitFrame(frame: unknown): void {
    this.emitRaw(JSON.stringify(frame))
  }

  emitRaw(data: string | Uint8Array): void {
    for (const listener of this.messageListeners) listener(data)
  }

  emitError(event: RemoteSocketErrorEvent): void {
    for (const listener of this.errorListeners) listener(event)
  }

  emitClose(code = 1006, reason = ""): void {
    this.readyState = WebSocket.CLOSED
    for (const listener of this.closeListeners) listener({ code, reason })
  }

  frames(): Array<RemoteFrame> {
    return this.sent.map((raw) => JSON.parse(raw) as RemoteFrame)
  }
}

const flush = async (turns = 4) => {
  for (let i = 0; i < turns; i += 1) await Promise.resolve()
}

const TOKEN_SECRET = "REMOTE-CONNECTOR-SECRET-MARKER-99"

const makeHarnessRemote = (
  harness: AgentHarness,
  overrides: Partial<RemoteClientOptions> = {},
) => {
  const sockets: Array<FakeRemoteSocket> = []
  const { handlers, onClose } = sessionHandlers(harness.hub)
  const retainedOriginal: RemoteClientOptions["retainedOriginal"] = (sessionId, contentId, referenceId) => {
    const content = harness.hub.store.conversation.retainedContent(sessionId, contentId, referenceId)
    if (content === null) return { status: "missing", message: `no retained content ${contentId}` }
    const rep = content.representations[0]
    if (!content.available || rep === undefined) {
      return { status: "unavailable", message: `retained content ${contentId} has no representation` }
    }
    const bytes = harness.hub.store.conversation.retainedContentBytes(sessionId, contentId, referenceId)
    if (bytes === null) return { status: "unavailable", message: `retained content ${contentId} has no bytes` }
    return { status: "ok", bytes, mediaType: rep.mediaType, filename: rep.filename ?? rep.representationId }
  }
  const stagedUploadOriginal: RemoteClientOptions["stagedUploadOriginal"] = (principal, uploadId) =>
    harness.hub.attachments.stagedUploadOriginal(senderOwner(principal), uploadId, Date.now())

  const client = new RemoteClient({
    db: harness.db,
    url: "wss://remote.example.test/v1/remote/connect",
    token: Redacted.make(TOKEN_SECRET),
    serverRevision: "rev-component-1",
    handlers,
    onClose,
    retainedOriginal,
    stagedUploadOriginal,
    maxFrameBytes: 2 * 1024 * 1024,
    reconnectMaxMs: 50,
    reconnectBaseMs: 10,
    random: () => 0.5,
    connectSocket: (url, options) => {
      const socket = new FakeRemoteSocket(url, options.headers)
      sockets.push(socket)
      return socket
    },
    ...overrides,
  })
  return { client, sockets, handlers, onClose, retainedOriginal, stagedUploadOriginal }
}

const openWelcomed = async (
  socket: FakeRemoteSocket,
  welcome: Partial<Extract<RemoteFrame, { type: "remote.welcome" }>> = {},
) => {
  socket.emitOpen()
  await flush()
  socket.emitFrame({
    type: "remote.welcome",
    harnessRecordId: "hrec-1",
    heartbeatIntervalMs: 30_000,
    maxFrameBytes: 2 * 1024 * 1024,
    ...welcome,
  })
  await flush()
}

describe("RemoteClient handshake and telemetry", () => {
  test("sends bearer header and remote.hello, negotiates welcome, and never leaks secrets to telemetry", async () => {
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRemote(harness)
    try {
      client.start()
      expect(sockets).toHaveLength(1)
      const socket = sockets[0]!
      expect(socket.headers.Authorization).toBe(`Bearer ${TOKEN_SECRET}`)

      await openWelcomed(socket)
      expect(client.state().status).toBe("connected")

      const hello = socket.frames()[0]
      expect(hello).toEqual({
        type: "remote.hello",
        remoteVersion: REMOTE_PROTOCOL_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        supportedVersions: [...PROTOCOL_VERSIONS],
        harnessId: harnessIdentity(harness.db),
        serverRevision: "rev-component-1",
        capabilities: HARNESS_CAPABILITIES,
      })

      await client.stop()
      expect(socket.closedWith?.code).toBe(1001)

      expect(await offCatalog(telemetry)).toEqual([])
      expect(await exportedText(telemetry)).not.toContain(TOKEN_SECRET)
      expect(telemetry.spans().some((span) => span.name === "ashe_agent.relay.connect")).toBe(true)
    } finally {
      await client.stop()
      await harness.cleanup()
    }
  })

  test("rejects remote.welcome with maxFrameBytes below 65536 as relay_protocol_error", async () => {
    const beforeLogs = telemetry.logs().length
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRemote(harness)
    try {
      client.start()
      const socket = sockets[0]!
      await openWelcomed(socket, { maxFrameBytes: REMOTE_MIN_MAX_FRAME_BYTES - 1 })

      expect(socket.closedWith?.code).toBe(1008)
      expect(client.state().status).toBe("reconnecting")
      expect(await offCatalog(telemetry)).toEqual([])
      const disconnected = telemetry
        .logs()
        .slice(beforeLogs)
        .find((log) => log.eventName === "ashe_agent.relay.disconnected")
      expect(disconnected?.attributes["error.type"]).toBe("relay_protocol_error")
    } finally {
      await client.stop()
      await harness.cleanup()
    }
  })
})

describe("RemoteClient single-client RPC, upload ownership, and cleanup", () => {
  test("dispatches pipelined remote.rpc requests on one client connection", async () => {
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRemote(harness)
    try {
      client.start()
      const socket = sockets[0]!
      await openWelcomed(socket)

      socket.emitFrame({
        type: "remote.rpc",
        payload: { jsonrpc: "2.0", id: "r1", method: "models.list", params: {} },
      })
      socket.emitFrame({
        type: "remote.rpc",
        payload: { jsonrpc: "2.0", id: "r2", method: "session.create", params: {} },
      })

      await waitFor("both RPC responses", () => {
        const rpcFrames = socket.frames().filter((frame) => frame.type === "remote.rpc")
        return rpcFrames.length >= 2 ? rpcFrames : undefined
      })

      const replies = socket.frames().filter((frame): frame is Extract<RemoteFrame, { type: "remote.rpc" }> =>
        frame.type === "remote.rpc",
      )
      const r1Reply = replies.find((frame) => (frame.payload as { id?: string }).id === "r1")!.payload as {
        id: string
        result: { models: unknown[] }
      }
      const r2Reply = replies.find((frame) => (frame.payload as { id?: string }).id === "r2")!.payload as {
        id: string
        result: { session: { id: string } }
      }
      expect(r1Reply.id).toBe("r1")
      expect(r1Reply.result.models.length).toBeGreaterThan(0)
      expect(r2Reply.id).toBe("r2")
      expect(typeof r2Reply.result.session.id).toBe("string")
    } finally {
      await client.stop()
      await harness.cleanup()
    }
  })

  test("binds staged uploads created over remote.rpc to remote:<connectionName>:<remoteId> matching virtual HTTP GET", async () => {
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRemote(harness)
    try {
      client.start()
      const socket = sockets[0]!
      await openWelcomed(socket, { harnessRecordId: "hrec-upload-owner" })

      const payloadBytes = new TextEncoder().encode("remote-attachment-bytes")
      const digest = new Bun.CryptoHasher("sha256").update(payloadBytes).digest("hex")

      socket.emitFrame({
        type: "remote.rpc",
        payload: {
          jsonrpc: "2.0",
          id: "u1",
          method: "upload.create",
          params: { draftId: "draft-1", name: "note.txt", mediaType: "text/plain", size: payloadBytes.byteLength },
        },
      })

      const created = await waitFor("upload.create response", () => {
        const frame = socket.frames().find(
          (candidate): candidate is Extract<RemoteFrame, { type: "remote.rpc" }> =>
            candidate.type === "remote.rpc" && (candidate.payload as { id?: string })?.id === "u1",
        )
        return frame?.payload as { result?: { upload: { uploadId: string } } } | undefined
      })
      const uploadId = created.result!.upload.uploadId

      socket.emitFrame({
        type: "remote.rpc",
        payload: {
          jsonrpc: "2.0",
          id: "u2",
          method: "upload.append",
          params: { uploadId, offset: 0, data: Buffer.from(payloadBytes).toString("base64") },
        },
      })
      socket.emitFrame({
        type: "remote.rpc",
        payload: {
          jsonrpc: "2.0",
          id: "u3",
          method: "upload.finalize",
          params: { uploadId, size: payloadBytes.byteLength, digest },
        },
      })
      await waitFor("upload.finalize response", () =>
        socket.frames().find(
          (candidate) => candidate.type === "remote.rpc" && (candidate.payload as { id?: string })?.id === "u3",
        ),
      )

      socket.emitFrame({
        type: "remote.http.request",
        requestId: "http-up",
        method: "GET",
        path: `/v1/uploads/${uploadId}/content`,
      })
      const chunks = await waitFor("remote upload chunks", () => {
        const received = socket.frames().filter(
          (candidate): candidate is Extract<RemoteFrame, { type: "remote.http.chunk" }> =>
            candidate.type === "remote.http.chunk" && candidate.requestId === "http-up",
        )
        return received.some((chunk) => chunk.eof) ? received : undefined
      })
      const responseFrame = socket.frames().find(
        (candidate): candidate is Extract<RemoteFrame, { type: "remote.http.response" }> =>
          candidate.type === "remote.http.response" && candidate.requestId === "http-up",
      )!
      expect(responseFrame.status).toBe(200)
      const assembled = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.dataBase64, "base64")))
      expect(new TextDecoder().decode(assembled)).toBe("remote-attachment-bytes")

      // A different remote owner cannot read this upload.
      const otherOwner = dispatchAuthorizedGet(
        `/v1/uploads/${uploadId}/content`,
        { principal: { kind: "remote", remoteId: "hrec-other", label: "remote" }, credentialExpiresAt: null },
        {
          db: harness.db,
          stagedUploadOriginal: (principal, id) => harness.hub.attachments.stagedUploadOriginal(senderOwner(principal), id, Date.now()),
        },
      )
      expect(otherOwner.status).toBe(404)
    } finally {
      await client.stop()
      await harness.cleanup()
    }
  })

  test("releases client title and tool registrations on connection drop so reconnect can reclaim them", async () => {
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRemote(harness)
    try {
      client.start()
      const firstSocket = sockets[0]!
      await openWelcomed(firstSocket)

      firstSocket.emitFrame({
        type: "remote.rpc",
        payload: {
          jsonrpc: "2.0",
          id: "t1",
          method: "client.registerTitles",
          params: {
            providerId: "chess-app",
            titles: [
              {
                key: "chess",
                title: "Chess Coach",
                description: "Chess coach",
                instructions: "Coach chess.",
                toolsets: ["chess"],
              },
            ],
          },
        },
      })
      firstSocket.emitFrame({
        type: "remote.rpc",
        payload: {
          jsonrpc: "2.0",
          id: "t2",
          method: "client.registerTools",
          params: {
            providerId: "chess-app",
            namespace: "chess",
            permission: "allow",
            toolset: "global",
            tools: [{ name: "move", description: "Make a move", inputSchema: { type: "object", properties: {} } }],
          },
        },
      })
      await waitFor("registrations confirmed", () =>
        firstSocket.frames().find(
          (frame) => frame.type === "remote.rpc" && (frame.payload as { id?: string })?.id === "t2",
        ),
      )

      // Drop the connection -> hub releases all registrations cleanly; reconnect can re-register immediately.
      firstSocket.emitClose(1006, "network drop")
      await waitFor("reconnect socket opened", () => (sockets.length >= 2 ? sockets[1] : undefined))
      const secondSocket = sockets[1]!
      await openWelcomed(secondSocket)

      secondSocket.emitFrame({
        type: "remote.rpc",
        payload: {
          jsonrpc: "2.0",
          id: "t-reclaim",
          method: "client.registerTools",
          params: {
            providerId: "other-app",
            namespace: "chess",
            permission: "allow",
            toolset: "global",
            tools: [{ name: "move", description: "Make a move", inputSchema: { type: "object", properties: {} } }],
          },
        },
      })
      const reclaimReply = await waitFor("reclaim reply", () =>
        secondSocket.frames().find(
          (frame): frame is Extract<RemoteFrame, { type: "remote.rpc" }> =>
            frame.type === "remote.rpc" && (frame.payload as { id?: string })?.id === "t-reclaim",
        ),
      )
      expect((reclaimReply.payload as { result?: { registered: string[] } }).result?.registered).toEqual(["chess_move"])
    } finally {
      await client.stop()
      await harness.cleanup()
    }
  })
})

describe("RemoteClient virtual HTTP allowlist, concurrency cap, and empty bodies", () => {
  test("serves /v1/auth/identity, returns 404 for disallowed paths, and terminates empty bodies with eof chunk", async () => {
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRemote(harness, {
      retainedOriginal: (sessionId, contentId, referenceId) =>
        sessionId === "s1" && contentId === "empty" && referenceId === "r1"
          ? { status: "ok", bytes: new Uint8Array(0), mediaType: "text/plain", filename: "empty.txt" }
          : { status: "missing", message: "missing" },
    })
    try {
      client.start()
      const socket = sockets[0]!
      await openWelcomed(socket, { harnessRecordId: "hrec-http" })

      socket.emitFrame({ type: "remote.http.request", requestId: "req-id", method: "GET", path: "/v1/auth/identity" })
      socket.emitFrame({ type: "remote.http.request", requestId: "req-404", method: "GET", path: "/v1/ws" })
      socket.emitFrame({ type: "remote.http.request", requestId: "req-empty", method: "GET", path: "/v1/content/s1/empty/r1" })

      await waitFor("all three HTTP responses complete", () => {
        const eofs = socket.frames().filter(
          (frame): frame is Extract<RemoteFrame, { type: "remote.http.chunk" }> =>
            frame.type === "remote.http.chunk" && frame.eof,
        )
        return eofs.length >= 3 ? eofs : undefined
      })

      const frames = socket.frames()
      const idResp = frames.find(
        (frame): frame is Extract<RemoteFrame, { type: "remote.http.response" }> =>
          frame.type === "remote.http.response" && frame.requestId === "req-id",
      )!
      expect(idResp.status).toBe(200)
      const idChunk = frames.find(
        (frame): frame is Extract<RemoteFrame, { type: "remote.http.chunk" }> =>
          frame.type === "remote.http.chunk" && frame.requestId === "req-id",
      )!
      expect(idChunk.eof).toBe(true)
      const idBody = JSON.parse(Buffer.from(idChunk.dataBase64, "base64").toString("utf8")) as {
        principal: { kind: string; remoteId: string; connectionName?: string; label: string }
        harnessId: string
      }
      expect(idBody.principal).toEqual({ kind: "remote", remoteId: "hrec-http", connectionName: "default", label: "default" })
      expect(idBody.harnessId).toBe(harnessIdentity(harness.db))

      const badResp = frames.find(
        (frame): frame is Extract<RemoteFrame, { type: "remote.http.response" }> =>
          frame.type === "remote.http.response" && frame.requestId === "req-404",
      )!
      expect(badResp.status).toBe(404)

      const emptyResp = frames.find(
        (frame): frame is Extract<RemoteFrame, { type: "remote.http.response" }> =>
          frame.type === "remote.http.response" && frame.requestId === "req-empty",
      )!
      const emptyChunk = frames.find(
        (frame): frame is Extract<RemoteFrame, { type: "remote.http.chunk" }> =>
          frame.type === "remote.http.chunk" && frame.requestId === "req-empty",
      )!
      expect(emptyResp.status).toBe(200)
      expect(emptyChunk).toEqual({
        type: "remote.http.chunk",
        requestId: "req-empty",
        seq: 0,
        dataBase64: "",
        eof: true,
      })

      expect(
        dispatchAuthorizedGet(
          "/v1/content/s1/empty/r1?raw=1",
          { principal: { kind: "remote", remoteId: "hrec-http", label: "remote" }, credentialExpiresAt: null },
          { db: harness.db },
        ).status,
      ).toBe(404)
    } finally {
      await client.stop()
      await harness.cleanup()
    }
  })

  test("caps concurrent virtual HTTP transfers at 16 and answers the 17th with 503 without dropping the connection", async () => {
    const harness = new AgentHarness()
    let releaseChunks!: () => void
    const chunkGate = new Promise<void>((resolve) => {
      releaseChunks = resolve
    })
    const twoChunkBody = new Uint8Array(60_000).fill(65)
    const { client, sockets } = makeHarnessRemote(harness, {
      retainedOriginal: () => ({ status: "ok", bytes: twoChunkBody, mediaType: "application/octet-stream", filename: "blob.bin" }),
      yieldChunk: () => chunkGate,
    })
    try {
      client.start()
      const socket = sockets[0]!
      await openWelcomed(socket, { maxFrameBytes: REMOTE_MIN_MAX_FRAME_BYTES })

      for (let i = 0; i < REMOTE_MAX_CONCURRENT_HTTP; i += 1) {
        socket.emitFrame({
          type: "remote.http.request",
          requestId: `req-${i}`,
          method: "GET",
          path: "/v1/content/s1/c1/r1",
        })
      }
      expect(client.state().activeHttp).toBe(16)

      socket.emitFrame({
        type: "remote.http.request",
        requestId: "req-overflow",
        method: "GET",
        path: "/v1/content/s1/c1/r1",
      })
      await waitFor("503 overflow response", () =>
        socket.frames().find(
          (frame) => frame.type === "remote.http.chunk" && frame.requestId === "req-overflow" && frame.eof,
        ),
      )

      const overflowResp = socket.frames().find(
        (frame): frame is Extract<RemoteFrame, { type: "remote.http.response" }> =>
          frame.type === "remote.http.response" && frame.requestId === "req-overflow",
      )!
      expect(overflowResp.status).toBe(503)
      expect(client.state().status).toBe("connected")

      releaseChunks()
      await waitFor("all 16 transfers finish", () => (client.state().activeHttp === 0 ? true : undefined))
    } finally {
      releaseChunks()
      await client.stop()
      await harness.cleanup()
    }
  })
})

describe("RemoteClient backpressure, heartbeats, and permanent rejection", () => {
  test("closes connection with 1008 and reconnects when outbound queue exceeds 16 MiB", async () => {
    expect(REMOTE_MAX_TUNNEL_OUTBOUND_BYTES).toBe(16 * 1024 * 1024)
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRemote(harness)
    try {
      client.start()
      const socket = sockets[0]!
      await openWelcomed(socket)

      socket.bufferedAmount = REMOTE_MAX_TUNNEL_OUTBOUND_BYTES
      socket.emitFrame({ type: "remote.ping", id: "p-over", sentAt: 1 })
      await flush()

      expect(socket.closedWith?.code).toBe(1008)
      await waitFor("reconnect scheduled and opened", () => (sockets.length >= 2 ? sockets[1] : undefined))
    } finally {
      await client.stop()
      await harness.cleanup()
    }
  })

  test("answers remote pings and tears down half-open connections when outbound ping misses pong deadline", async () => {
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRemote(harness, { pongTimeoutMs: 25 })
    try {
      client.start()
      const socket = sockets[0]!
      await openWelcomed(socket, { heartbeatIntervalMs: 30 })

      socket.emitFrame({ type: "remote.ping", id: "hub-ping-1", sentAt: 12345 })
      const pong = await waitFor("remote.pong reply", () =>
        socket.frames().find(
          (frame): frame is Extract<RemoteFrame, { type: "remote.pong" }> =>
            frame.type === "remote.pong" && frame.id === "hub-ping-1",
        ),
      )
      expect(pong.sentAt).toBe(12345)

      const outboundPing = await waitFor("client idle ping", () =>
        socket.frames().find((frame) => frame.type === "remote.ping"),
      )
      expect(outboundPing.type).toBe("remote.ping")
      await waitFor("half-open connection torn down and reconnected", () => (sockets.length >= 2 ? sockets[1] : undefined))
      expect(socket.closedWith).not.toBeNull()
    } finally {
      await client.stop()
      await harness.cleanup()
    }
  })

  test("stops reconnecting permanently on remote.rejected and HTTP 401/403 upgrade refusals", async () => {
    for (const code of ["unauthorized", "revoked", "harness_mismatch", "unsupported_version"] as const) {
      const beforeLogs = telemetry.logs().length
      const harness = new AgentHarness()
      const { client, sockets } = makeHarnessRemote(harness)
      try {
        client.start()
        const socket = sockets[0]!
        socket.emitOpen()
        await flush()
        socket.emitFrame({ type: "remote.rejected", code, message: "denied" })
        await flush()

        expect(client.state().status).toBe("rejected")
        expect(client.state().rejectionCode).toBe(code)
        expect(socket.closedWith?.code).toBe(1008)
        expect(sockets).toHaveLength(1)

        expect(await offCatalog(telemetry)).toEqual([])
        const rejectedLog = telemetry
          .logs()
          .slice(beforeLogs)
          .find((log) => log.eventName === "ashe_agent.relay.rejected")
        expect(rejectedLog?.attributes["error.type"]).toBe(`relay_${code}`)
        expect(await exportedText(telemetry)).not.toContain(TOKEN_SECRET)
      } finally {
        await client.stop()
        await harness.cleanup()
      }
    }

    const beforeLogs = telemetry.logs().length
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRemote(harness)
    try {
      client.start()
      const socket = sockets[0]!
      socket.emitError({ message: "WebSocket connection failed: Expected 101 status code: 401" })
      socket.emitClose(1006, "")
      await flush()

      expect(client.state().status).toBe("rejected")
      expect(client.state().rejectionCode).toBe("upgrade_refused")
      expect(sockets).toHaveLength(1)

      expect(await offCatalog(telemetry)).toEqual([])
      const rejectedLog = telemetry
        .logs()
        .slice(beforeLogs)
        .find((log) => log.eventName === "ashe_agent.relay.rejected")
      expect(rejectedLog?.attributes["error.type"]).toBe("relay_unauthorized")
    } finally {
      await client.stop()
      await harness.cleanup()
    }
  })

  test("deduplicates Cache-Control and treats remote.http.cancel read aborts as canceled without onInternalError", async () => {
    const harness = new AgentHarness()
    const internalErrors: Array<{ operation: string; failure: unknown }> = []
    let readAbortReject!: (reason?: unknown) => void
    let streamStartedResolve!: () => void
    const streamStarted = new Promise<void>((resolve) => {
      streamStartedResolve = resolve
    })
    let canceledUpstream = false

    const { client, sockets } = makeHarnessRemote(harness, {
      onInternalError: (operation, failure) => {
        internalErrors.push({ operation, failure })
      },
      browserLiveStream: async (_sessionId, opts) => {
        const body = new ReadableStream<Uint8Array>({
          pull() {
            streamStartedResolve()
            return new Promise<void>((_resolve, reject) => {
              readAbortReject = reject
              opts.signal.addEventListener(
                "abort",
                () => {
                  canceledUpstream = true
                  reject(new DOMException("The operation was aborted.", "AbortError"))
                },
                { once: true },
              )
            })
          },
          cancel() {
            canceledUpstream = true
          },
        })
        return new Response(body, {
          status: 200,
          headers: {
            "content-type": "video/mp4",
            "cache-control": "public, max-age=3600",
          },
        })
      },
    })

    try {
      client.start()
      const socket = sockets[0]!
      await openWelcomed(socket)

      socket.emitFrame({
        type: "remote.http.request",
        requestId: "req-live-cancel",
        method: "GET",
        path: "/v1/browser/sess-1/live?stream=grid",
      })

      const responseFrame = await waitFor("remote.http.response frame", () =>
        socket.frames().find(
          (frame): frame is Extract<RemoteFrame, { type: "remote.http.response" }> =>
            frame.type === "remote.http.response" && frame.requestId === "req-live-cancel",
        ),
      )
      const cacheControlEntries = Object.entries(responseFrame.headers).filter(
        ([key]) => key.toLowerCase() === "cache-control",
      )
      expect(cacheControlEntries).toEqual([["Cache-Control", "no-store"]])

      await streamStarted
      socket.emitFrame({ type: "remote.http.cancel", requestId: "req-live-cancel" })
      await flush(10)
      readAbortReject?.(new DOMException("The operation was aborted.", "AbortError"))
      await flush(10)

      expect(canceledUpstream).toBe(true)
      expect(internalErrors).toEqual([])
    } finally {
      await client.stop()
      await harness.cleanup()
    }
  })

  test("bridges remote.ws.* VNC tunnel frames bidirectionally and tears down upstream on disconnect", async () => {
    const harness = new AgentHarness()
    const upstreamReceived: Array<Uint8Array> = []
    let upstreamClosed = 0
    const mockUpstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, server) {
        if (server.upgrade(request)) return undefined
        return new Response("upgrade required", { status: 426 })
      },
      websocket: {
        open(ws) {
          ws.send(new TextEncoder().encode("RFB 003.008\n"))
        },
        message(ws, raw) {
          const bytes = typeof raw === "string" ? new TextEncoder().encode(raw) : new Uint8Array(raw)
          upstreamReceived.push(bytes)
          ws.send(bytes)
        },
        close() {
          upstreamClosed += 1
        },
      },
    })
    const { client, sockets } = makeHarnessRemote(harness, {
      maxConcurrentWs: 1,
      browserVncSocket: (sessionId) => {
        if (sessionId !== "sess-vnc") {
          return { ok: false, status: 404, code: "not_found", message: "not found" }
        }
        const ws = new WebSocket(`ws://127.0.0.1:${mockUpstream.port}/`)
        ws.binaryType = "arraybuffer"
        return { ok: true, socket: ws }
      },
    })

    try {
      client.start()
      const socket = sockets[0]!
      await openWelcomed(socket)

      // Open valid VNC tunnel
      socket.emitFrame({ type: "remote.ws.open", id: "ws-1", path: "/v1/browser/sess-vnc/vnc" })
      await waitFor("remote.ws.opened frame", () =>
        socket.frames().find((frame) => frame.type === "remote.ws.opened" && frame.id === "ws-1"),
      )

      // Receive initial RFB banner
      const banner = await waitFor("RFB banner data", () =>
        socket.frames().find(
          (frame): frame is Extract<RemoteFrame, { type: "remote.ws.data" }> =>
            frame.type === "remote.ws.data" && frame.id === "ws-1",
        ),
      )
      expect(banner.binary).toBe(true)
      expect(Buffer.from(banner.data, "base64").toString("utf8")).toBe("RFB 003.008\n")

      // Send binary frame client -> upstream -> echoed back
      socket.emitFrame({
        type: "remote.ws.data",
        id: "ws-1",
        data: Buffer.from([9, 8, 7, 6]).toString("base64"),
        binary: true,
      })
      await waitFor("echoed binary data", () =>
        socket
          .frames()
          .filter(
            (frame): frame is Extract<RemoteFrame, { type: "remote.ws.data" }> =>
              frame.type === "remote.ws.data" && frame.id === "ws-1",
          ).length >= 2
          ? true
          : undefined,
      )
      expect(Array.from(upstreamReceived[0]!)).toEqual([9, 8, 7, 6])

      // Concurrency limit rejects second tunnel with remote.ws.close (1013)
      socket.emitFrame({ type: "remote.ws.open", id: "ws-2", path: "/v1/browser/sess-vnc/vnc" })
      const rejected = await waitFor("concurrency close frame", () =>
        socket.frames().find(
          (frame): frame is Extract<RemoteFrame, { type: "remote.ws.close" }> =>
            frame.type === "remote.ws.close" && frame.id === "ws-2",
        ),
      )
      expect(rejected.code).toBe(1013)

      // Stopping remote client closes active upstream VNC socket
      await client.stop()
      await waitFor("upstream closed on disconnect", () => (upstreamClosed >= 1 ? true : undefined))
    } finally {
      await client.stop()
      await mockUpstream.stop(true)
      await harness.cleanup()
    }
  })
})
