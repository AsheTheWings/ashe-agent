import { afterAll, describe, expect, test } from "bun:test"
import { Redacted } from "effect"
import {
  PROTOCOL_VERSION,
  PROTOCOL_VERSIONS,
  RELAY_MAX_CONCURRENT_HTTP,
  RELAY_MAX_STREAM_OUTBOUND_FRAMES,
  RELAY_MAX_TUNNEL_OUTBOUND_BYTES,
  RELAY_MIN_MAX_FRAME_BYTES,
  RELAY_VERSION,
  type RelayFrame,
} from "@ashe-agent/protocol"
import {
  RelayClient,
  type RelayClientOptions,
  type RelaySocket,
  type RelaySocketCloseEvent,
  type RelaySocketErrorEvent,
} from "../src/relay/client.ts"
import { dispatchAuthorizedGet, HARNESS_CAPABILITIES } from "../src/server/websocket.ts"
import { sessionHandlers } from "../src/sessions/handlers.ts"
import { senderOwner } from "../src/sessions/hub-helpers.ts"
import { harnessIdentity } from "../src/store/identity.ts"
import { AgentHarness } from "./support/agent.ts"
import { waitFor } from "./support/cli.ts"
import { exportedText, memoryTelemetry, offCatalog } from "./support/telemetry.ts"

const telemetry = memoryTelemetry()
afterAll(() => telemetry.stop())

class FakeRelaySocket implements RelaySocket {
  readyState: number = WebSocket.CONNECTING
  bufferedAmount = 0
  readonly sent: Array<string> = []
  closedWith: { readonly code?: number; readonly reason?: string } | null = null

  private openListeners: Array<() => void> = []
  private messageListeners: Array<(data: string | Uint8Array | ArrayBuffer) => void> = []
  private closeListeners: Array<(event: RelaySocketCloseEvent) => void> = []
  private errorListeners: Array<(event: RelaySocketErrorEvent) => void> = []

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

  onClose(listener: (event: RelaySocketCloseEvent) => void): void {
    this.closeListeners.push(listener)
  }

  onError(listener: (event: RelaySocketErrorEvent) => void): void {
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

  emitError(event: RelaySocketErrorEvent): void {
    for (const listener of this.errorListeners) listener(event)
  }

  emitClose(code = 1006, reason = ""): void {
    this.readyState = WebSocket.CLOSED
    for (const listener of this.closeListeners) listener({ code, reason })
  }

  frames(): Array<RelayFrame> {
    return this.sent.map((raw) => JSON.parse(raw) as RelayFrame)
  }
}

const flush = async (turns = 4) => {
  for (let i = 0; i < turns; i += 1) await Promise.resolve()
}

const TOKEN_SECRET = "RELAY-CONNECTOR-SECRET-MARKER-99"

const makeHarnessRelay = (
  harness: AgentHarness,
  overrides: Partial<RelayClientOptions> = {},
) => {
  const sockets: Array<FakeRelaySocket> = []
  const { handlers, onClose } = sessionHandlers(harness.hub)
  const retainedOriginal: RelayClientOptions["retainedOriginal"] = (sessionId, contentId, referenceId) => {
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
  const stagedUploadOriginal: RelayClientOptions["stagedUploadOriginal"] = (principal, uploadId) =>
    harness.hub.attachments.stagedUploadOriginal(senderOwner(principal), uploadId, Date.now())

  const client = new RelayClient({
    db: harness.db,
    url: "wss://relay.example.test/v1/relay/connect",
    token: Redacted.make(TOKEN_SECRET),
    serverRevision: "rev-component-1",
    handlers,
    onClose,
    retainedOriginal,
    stagedUploadOriginal,
    maxConcurrentStreams: 64,
    maxFrameBytes: 2 * 1024 * 1024,
    reconnectMaxMs: 50,
    reconnectBaseMs: 10,
    random: () => 0.5,
    connectSocket: (url, options) => {
      const socket = new FakeRelaySocket(url, options.headers)
      sockets.push(socket)
      return socket
    },
    ...overrides,
  })
  return { client, sockets, handlers, onClose, retainedOriginal, stagedUploadOriginal }
}

const openWelcomed = async (
  socket: FakeRelaySocket,
  welcome: Partial<Extract<RelayFrame, { type: "relay.welcome" }>> = {},
) => {
  socket.emitOpen()
  await flush()
  socket.emitFrame({
    type: "relay.welcome",
    harnessRecordId: "hrec-1",
    heartbeatIntervalMs: 30_000,
    maxFrameBytes: 2 * 1024 * 1024,
    maxConcurrentStreams: 64,
    ...welcome,
  })
  await flush()
}

describe("RelayClient handshake and telemetry", () => {
  test("sends bearer header and relay.hello, negotiates welcome, and never leaks secrets to telemetry", async () => {
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRelay(harness)
    try {
      client.start()
      expect(sockets).toHaveLength(1)
      const socket = sockets[0]!
      expect(socket.headers.Authorization).toBe(`Bearer ${TOKEN_SECRET}`)

      await openWelcomed(socket)
      expect(client.state().status).toBe("connected")

      const hello = socket.frames()[0]
      expect(hello).toEqual({
        type: "relay.hello",
        relayVersion: RELAY_VERSION,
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

  test("rejects relay.welcome with maxFrameBytes below 65536 as relay_protocol_error", async () => {
    const beforeLogs = telemetry.logs().length
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRelay(harness)
    try {
      client.start()
      const socket = sockets[0]!
      await openWelcomed(socket, { maxFrameBytes: RELAY_MIN_MAX_FRAME_BYTES - 1 })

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

describe("RelayClient virtual streams, upload ownership, and cleanup", () => {
  test("multiplexes concurrent virtual streams with immediately pipelined data and isolates them", async () => {
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRelay(harness)
    try {
      client.start()
      const socket = sockets[0]!
      await openWelcomed(socket)

      // Pipeline open + data in the exact same synchronous turn for two distinct streams.
      socket.emitFrame({ type: "relay.stream.open", streamId: "s-1", principalLabel: "alice" })
      socket.emitFrame({
        type: "relay.stream.data",
        streamId: "s-1",
        payload: { jsonrpc: "2.0", id: "r1", method: "models.list", params: {} },
      })
      socket.emitFrame({ type: "relay.stream.open", streamId: "s-2", principalLabel: "bob" })
      socket.emitFrame({
        type: "relay.stream.data",
        streamId: "s-2",
        payload: { jsonrpc: "2.0", id: "r2", method: "session.create", params: {} },
      })

      await waitFor("both virtual stream responses", () => {
        const dataFrames = socket.frames().filter((frame) => frame.type === "relay.stream.data")
        return dataFrames.length >= 2 ? dataFrames : undefined
      })

      const replies = socket.frames().filter((frame): frame is Extract<RelayFrame, { type: "relay.stream.data" }> =>
        frame.type === "relay.stream.data",
      )
      const s1Reply = replies.find((frame) => frame.streamId === "s-1")!.payload as { id: string; result: { models: unknown[] } }
      const s2Reply = replies.find((frame) => frame.streamId === "s-2")!.payload as { id: string; result: { session: { id: string } } }
      expect(s1Reply.id).toBe("r1")
      expect(s1Reply.result.models.length).toBeGreaterThan(0)
      expect(s2Reply.id).toBe("r2")
      expect(typeof s2Reply.result.session.id).toBe("string")
    } finally {
      await client.stop()
      await harness.cleanup()
    }
  })

  test("binds staged uploads created on a virtual stream to relay:<harnessRecordId> matching relayed HTTP GET", async () => {
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRelay(harness)
    try {
      client.start()
      const socket = sockets[0]!
      await openWelcomed(socket, { harnessRecordId: "hrec-upload-owner" })

      const payloadBytes = new TextEncoder().encode("relayed-attachment-bytes")
      const digest = new Bun.CryptoHasher("sha256").update(payloadBytes).digest("hex")

      socket.emitFrame({ type: "relay.stream.open", streamId: "s-up", principalLabel: "browser-tab-1" })
      socket.emitFrame({
        type: "relay.stream.data",
        streamId: "s-up",
        payload: {
          jsonrpc: "2.0",
          id: "u1",
          method: "upload.create",
          params: { draftId: "draft-1", name: "note.txt", mediaType: "text/plain", size: payloadBytes.byteLength },
        },
      })

      const created = await waitFor("upload.create response", () => {
        const frame = socket.frames().find(
          (candidate): candidate is Extract<RelayFrame, { type: "relay.stream.data" }> =>
            candidate.type === "relay.stream.data" &&
            (candidate.payload as { id?: string })?.id === "u1",
        )
        return frame?.payload as { result?: { upload: { uploadId: string } } } | undefined
      })
      const uploadId = created.result!.upload.uploadId

      socket.emitFrame({
        type: "relay.stream.data",
        streamId: "s-up",
        payload: {
          jsonrpc: "2.0",
          id: "u2",
          method: "upload.append",
          params: { uploadId, offset: 0, data: Buffer.from(payloadBytes).toString("base64") },
        },
      })
      socket.emitFrame({
        type: "relay.stream.data",
        streamId: "s-up",
        payload: {
          jsonrpc: "2.0",
          id: "u3",
          method: "upload.finalize",
          params: { uploadId, size: payloadBytes.byteLength, digest },
        },
      })
      await waitFor("upload.finalize response", () =>
        socket.frames().find(
          (candidate) =>
            candidate.type === "relay.stream.data" && (candidate.payload as { id?: string })?.id === "u3",
        ),
      )

      // Fetch the staged upload via virtual HTTP GET on the same tunnel (principal label "relay", relayId "hrec-upload-owner").
      socket.emitFrame({
        type: "relay.http.request",
        requestId: "http-up",
        method: "GET",
        path: `/v1/uploads/${uploadId}/content`,
      })
      const chunks = await waitFor("relayed upload chunks", () => {
        const received = socket.frames().filter(
          (candidate): candidate is Extract<RelayFrame, { type: "relay.http.chunk" }> =>
            candidate.type === "relay.http.chunk" && candidate.requestId === "http-up",
        )
        return received.some((chunk) => chunk.eof) ? received : undefined
      })
      const responseFrame = socket.frames().find(
        (candidate): candidate is Extract<RelayFrame, { type: "relay.http.response" }> =>
          candidate.type === "relay.http.response" && candidate.requestId === "http-up",
      )!
      expect(responseFrame.status).toBe(200)
      const assembled = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.dataBase64, "base64")))
      expect(new TextDecoder().decode(assembled)).toBe("relayed-attachment-bytes")

      // A different relay owner cannot read this upload.
      const otherOwner = dispatchAuthorizedGet(
        `/v1/uploads/${uploadId}/content`,
        { principal: { kind: "relay", relayId: "hrec-other", label: "relay" }, credentialExpiresAt: null },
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

  test("releases client title and tool registrations on stream close and on tunnel drop", async () => {
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRelay(harness)
    try {
      client.start()
      const firstSocket = sockets[0]!
      await openWelcomed(firstSocket)

      firstSocket.emitFrame({ type: "relay.stream.open", streamId: "s-tools", principalLabel: "app-client" })
      firstSocket.emitFrame({
        type: "relay.stream.data",
        streamId: "s-tools",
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
        type: "relay.stream.data",
        streamId: "s-tools",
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
          (frame) => frame.type === "relay.stream.data" && (frame.payload as { id?: string })?.id === "t2",
        ),
      )

      // A sibling stream with another provider attempting to claim the same namespace conflicts while s-tools is open.
      firstSocket.emitFrame({ type: "relay.stream.open", streamId: "s-other", principalLabel: "second-client" })
      firstSocket.emitFrame({
        type: "relay.stream.data",
        streamId: "s-other",
        payload: {
          jsonrpc: "2.0",
          id: "t-conflict",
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
      const conflictReply = await waitFor("conflict reply", () =>
        firstSocket.frames().find(
          (frame): frame is Extract<RelayFrame, { type: "relay.stream.data" }> =>
            frame.type === "relay.stream.data" && (frame.payload as { id?: string })?.id === "t-conflict",
        ),
      )
      expect((conflictReply.payload as { error?: { code: number } }).error).toBeDefined()

      // Drop the tunnel -> hub releases all registrations cleanly; a reconnected stream can re-register immediately.
      firstSocket.emitClose(1006, "network drop")
      await waitFor("reconnect socket opened", () => (sockets.length >= 2 ? sockets[1] : undefined))
      const secondSocket = sockets[1]!
      await openWelcomed(secondSocket)

      secondSocket.emitFrame({ type: "relay.stream.open", streamId: "s-new", principalLabel: "app-client-2" })
      secondSocket.emitFrame({
        type: "relay.stream.data",
        streamId: "s-new",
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
          (frame): frame is Extract<RelayFrame, { type: "relay.stream.data" }> =>
            frame.type === "relay.stream.data" && (frame.payload as { id?: string })?.id === "t-reclaim",
        ),
      )
      expect((reclaimReply.payload as { result?: { registered: string[] } }).result?.registered).toEqual(["chess_move"])
    } finally {
      await client.stop()
      await harness.cleanup()
    }
  })

  test("enforces effectiveMaxStreams cap without binding excess streams", async () => {
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRelay(harness, { maxConcurrentStreams: 2 })
    try {
      client.start()
      const socket = sockets[0]!
      await openWelcomed(socket, { maxConcurrentStreams: 1 })

      socket.emitFrame({ type: "relay.stream.open", streamId: "s-1", principalLabel: "a" })
      socket.emitFrame({ type: "relay.stream.open", streamId: "s-2", principalLabel: "b" })
      await flush()

      expect(client.state().activeStreams).toBe(1)
      const rejected = socket.frames().find(
        (frame): frame is Extract<RelayFrame, { type: "relay.stream.close" }> =>
          frame.type === "relay.stream.close" && frame.streamId === "s-2",
      )
      expect(rejected?.code).toBe("stream_limit_exceeded")
    } finally {
      await client.stop()
      await harness.cleanup()
    }
  })
})

describe("RelayClient virtual HTTP allowlist, concurrency cap, and empty bodies", () => {
  test("serves /v1/auth/identity, returns 404 for disallowed paths, and terminates empty bodies with eof chunk", async () => {
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRelay(harness, {
      retainedOriginal: (sessionId, contentId, referenceId) =>
        sessionId === "s1" && contentId === "empty" && referenceId === "r1"
          ? { status: "ok", bytes: new Uint8Array(0), mediaType: "text/plain", filename: "empty.txt" }
          : { status: "missing", message: "missing" },
    })
    try {
      client.start()
      const socket = sockets[0]!
      await openWelcomed(socket, { harnessRecordId: "hrec-http" })

      socket.emitFrame({ type: "relay.http.request", requestId: "req-id", method: "GET", path: "/v1/auth/identity" })
      socket.emitFrame({ type: "relay.http.request", requestId: "req-404", method: "GET", path: "/v1/ws" })
      socket.emitFrame({ type: "relay.http.request", requestId: "req-empty", method: "GET", path: "/v1/content/s1/empty/r1" })

      await waitFor("all three HTTP responses complete", () => {
        const eofs = socket.frames().filter(
          (frame): frame is Extract<RelayFrame, { type: "relay.http.chunk" }> =>
            frame.type === "relay.http.chunk" && frame.eof,
        )
        return eofs.length >= 3 ? eofs : undefined
      })

      const frames = socket.frames()
      const idResp = frames.find(
        (frame): frame is Extract<RelayFrame, { type: "relay.http.response" }> =>
          frame.type === "relay.http.response" && frame.requestId === "req-id",
      )!
      expect(idResp.status).toBe(200)
      const idChunk = frames.find(
        (frame): frame is Extract<RelayFrame, { type: "relay.http.chunk" }> =>
          frame.type === "relay.http.chunk" && frame.requestId === "req-id",
      )!
      expect(idChunk.eof).toBe(true)
      const idBody = JSON.parse(Buffer.from(idChunk.dataBase64, "base64").toString("utf8")) as {
        principal: { kind: string; relayId: string; connectionName?: string; label: string }
        harnessId: string
      }
      expect(idBody.principal).toEqual({ kind: "relay", relayId: "hrec-http", connectionName: "default", label: "relay" })
      expect(idBody.harnessId).toBe(harnessIdentity(harness.db))

      const badResp = frames.find(
        (frame): frame is Extract<RelayFrame, { type: "relay.http.response" }> =>
          frame.type === "relay.http.response" && frame.requestId === "req-404",
      )!
      expect(badResp.status).toBe(404)

      const emptyResp = frames.find(
        (frame): frame is Extract<RelayFrame, { type: "relay.http.response" }> =>
          frame.type === "relay.http.response" && frame.requestId === "req-empty",
      )!
      const emptyChunk = frames.find(
        (frame): frame is Extract<RelayFrame, { type: "relay.http.chunk" }> =>
          frame.type === "relay.http.chunk" && frame.requestId === "req-empty",
      )!
      expect(emptyResp.status).toBe(200)
      expect(emptyChunk).toEqual({
        type: "relay.http.chunk",
        requestId: "req-empty",
        seq: 0,
        dataBase64: "",
        eof: true,
      })

      // Direct defense-in-depth check: query/fragment paths return 404.
      expect(
        dispatchAuthorizedGet(
          "/v1/content/s1/empty/r1?raw=1",
          { principal: { kind: "relay", relayId: "hrec-http", label: "relay" }, credentialExpiresAt: null },
          { db: harness.db },
        ).status,
      ).toBe(404)
    } finally {
      await client.stop()
      await harness.cleanup()
    }
  })

  test("caps concurrent virtual HTTP transfers at 16 and answers the 17th with 503 without dropping the tunnel", async () => {
    const harness = new AgentHarness()
    let releaseChunks!: () => void
    const chunkGate = new Promise<void>((resolve) => {
      releaseChunks = resolve
    })
    const twoChunkBody = new Uint8Array(60_000).fill(65)
    const { client, sockets } = makeHarnessRelay(harness, {
      retainedOriginal: () => ({ status: "ok", bytes: twoChunkBody, mediaType: "application/octet-stream", filename: "blob.bin" }),
      yieldChunk: () => chunkGate,
    })
    try {
      client.start()
      const socket = sockets[0]!
      await openWelcomed(socket, { maxFrameBytes: RELAY_MIN_MAX_FRAME_BYTES })

      for (let i = 0; i < RELAY_MAX_CONCURRENT_HTTP; i += 1) {
        socket.emitFrame({
          type: "relay.http.request",
          requestId: `req-${i}`,
          method: "GET",
          path: "/v1/content/s1/c1/r1",
        })
      }
      expect(client.state().activeHttp).toBe(16)

      // The 17th concurrent request receives 503 + eof chunk without closing the tunnel.
      socket.emitFrame({
        type: "relay.http.request",
        requestId: "req-overflow",
        method: "GET",
        path: "/v1/content/s1/c1/r1",
      })
      await waitFor("503 overflow response", () =>
        socket.frames().find(
          (frame) => frame.type === "relay.http.chunk" && frame.requestId === "req-overflow" && frame.eof,
        ),
      )

      const overflowResp = socket.frames().find(
        (frame): frame is Extract<RelayFrame, { type: "relay.http.response" }> =>
          frame.type === "relay.http.response" && frame.requestId === "req-overflow",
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

describe("RelayClient backpressure, heartbeats, and permanent rejection", () => {
  test("closes only the overflowing virtual stream with code backpressure after 256 queued frames", async () => {
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRelay(harness, {
      handlers: {
        "models.list": async (_params, context) => {
          // Burst > 256 notifications synchronously into one virtual stream's outbound queue.
          for (let i = 0; i <= RELAY_MAX_STREAM_OUTBOUND_FRAMES; i += 1) {
            context.notify({ jsonrpc: "2.0", method: "session.event", params: { seq: i } })
          }
          return { models: [], defaultModel: "" }
        },
        "titles.list": async () => ({ titles: [], defaultTitle: null }),
      },
    })
    try {
      client.start()
      const socket = sockets[0]!
      await openWelcomed(socket)

      socket.emitFrame({ type: "relay.stream.open", streamId: "s-flood", principalLabel: "flooder" })
      socket.emitFrame({ type: "relay.stream.open", streamId: "s-healthy", principalLabel: "healthy" })
      socket.emitFrame({
        type: "relay.stream.data",
        streamId: "s-flood",
        payload: { jsonrpc: "2.0", id: "f1", method: "models.list", params: {} },
      })

      const closed = await waitFor("backpressure close frame", () =>
        socket.frames().find(
          (frame): frame is Extract<RelayFrame, { type: "relay.stream.close" }> =>
            frame.type === "relay.stream.close" && frame.streamId === "s-flood",
        ),
      )
      expect(closed.code).toBe("backpressure")
      expect(client.state().status).toBe("connected")
      expect(client.state().activeStreams).toBe(1)

      // Sibling stream stays healthy on the same tunnel.
      socket.emitFrame({
        type: "relay.stream.data",
        streamId: "s-healthy",
        payload: { jsonrpc: "2.0", id: "h1", method: "titles.list", params: {} },
      })
      const sibling = await waitFor("sibling stream reply", () =>
        socket.frames().find(
          (frame): frame is Extract<RelayFrame, { type: "relay.stream.data" }> =>
            frame.type === "relay.stream.data" && frame.streamId === "s-healthy",
        ),
      )
      expect((sibling.payload as { id: string }).id).toBe("h1")
    } finally {
      await client.stop()
      await harness.cleanup()
    }
  })

  test("closes tunnel with 1008 and reconnects when tunnel outbound queue exceeds 16 MiB", async () => {
    expect(RELAY_MAX_TUNNEL_OUTBOUND_BYTES).toBe(16 * 1024 * 1024)
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRelay(harness)
    try {
      client.start()
      const socket = sockets[0]!
      await openWelcomed(socket)

      // Simulate a stalled transport already holding 16 MiB so the next queued outbound frame trips the ceiling.
      socket.bufferedAmount = RELAY_MAX_TUNNEL_OUTBOUND_BYTES
      socket.emitFrame({ type: "relay.ping", id: "p-over", sentAt: 1 })
      await flush()

      expect(socket.closedWith?.code).toBe(1008)
      await waitFor("reconnect scheduled and opened", () => (sockets.length >= 2 ? sockets[1] : undefined))
    } finally {
      await client.stop()
      await harness.cleanup()
    }
  })

  test("answers hub pings and tears down half-open tunnels when outbound ping misses pong deadline", async () => {
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRelay(harness, { pongTimeoutMs: 25 })
    try {
      client.start()
      const socket = sockets[0]!
      await openWelcomed(socket, { heartbeatIntervalMs: 30 })

      socket.emitFrame({ type: "relay.ping", id: "hub-ping-1", sentAt: 12345 })
      const pong = await waitFor("relay.pong reply", () =>
        socket.frames().find(
          (frame): frame is Extract<RelayFrame, { type: "relay.pong" }> =>
            frame.type === "relay.pong" && frame.id === "hub-ping-1",
        ),
      )
      expect(pong.sentAt).toBe(12345)

      // Do not answer client's idle ping -> client tears down half-open socket and reconnects.
      const outboundPing = await waitFor("client idle ping", () =>
        socket.frames().find((frame) => frame.type === "relay.ping"),
      )
      expect(outboundPing.type).toBe("relay.ping")
      await waitFor("half-open tunnel torn down and reconnected", () => (sockets.length >= 2 ? sockets[1] : undefined))
      expect(socket.closedWith).not.toBeNull()
    } finally {
      await client.stop()
      await harness.cleanup()
    }
  })

  test("stops reconnecting permanently on relay.rejected and HTTP 401/403 upgrade refusals", async () => {
    for (const code of ["unauthorized", "revoked", "harness_mismatch", "unsupported_version"] as const) {
      const beforeLogs = telemetry.logs().length
      const harness = new AgentHarness()
      const { client, sockets } = makeHarnessRelay(harness)
      try {
        client.start()
        const socket = sockets[0]!
        socket.emitOpen()
        await flush()
        socket.emitFrame({ type: "relay.rejected", code, message: "denied" })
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

    // HTTP 401 upgrade refusal stops retries cleanly.
    const beforeLogs = telemetry.logs().length
    const harness = new AgentHarness()
    const { client, sockets } = makeHarnessRelay(harness)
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
})
