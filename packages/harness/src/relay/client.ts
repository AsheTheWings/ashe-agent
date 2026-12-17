import type { Database } from "bun:sqlite"
import { Redacted, Result } from "effect"
import {
  computeRelayHttpChunkBytes,
  decodeRelayFrame,
  ErrorCode,
  OWNER_IDENTITY_PATH,
  PROTOCOL_VERSION,
  PROTOCOL_VERSIONS,
  RELAY_MAX_CONCURRENT_HTTP,
  RELAY_MAX_STREAM_OUTBOUND_FRAMES,
  RELAY_MAX_TUNNEL_OUTBOUND_BYTES,
  RELAY_MIN_MAX_FRAME_BYTES,
  RELAY_VERSION,
  RETAINED_CONTENT_PATH,
  STAGED_UPLOAD_CONTENT_PATH,
  type RelayFrame,
  type RelayRejectionCode,
  type RequestId,
  type Sender,
} from "@ashe-agent/protocol"
import {
  decodeProtocolRequest,
  dispatchAuthenticatedRequest,
  dispatchAuthorizedGet,
  HARNESS_CAPABILITIES,
  POLICY_VIOLATION,
  traceProtocolRequest,
  type Connection,
  type Handlers,
  type WebSocketServerOptions,
} from "../server/websocket.ts"
import { harnessIdentity } from "../store/identity.ts"
import { countOne, emitLog, endSpan, startSpan, type ErrorClass } from "../telemetry/signals.ts"
import { computeReconnectDelayMs } from "./url.ts"

const GOING_AWAY = 1001
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000
const DEFAULT_RECONNECT_BASE_MS = 500
const DRAIN_RETRY_MS = 10

export interface RelaySocketCloseEvent {
  readonly code: number
  readonly reason: string
}

export interface RelaySocketErrorEvent {
  readonly message?: string
  readonly upgradeStatus?: number
}

/** Minimal WebSocket transport surface used by `RelayClient`, allowing both Bun `WebSocket` and in-process fakes. */
export interface RelaySocket {
  readonly readyState: number
  readonly bufferedAmount: number
  send(data: string): void
  close(code?: number, reason?: string): void
  onOpen(listener: () => void): void
  onMessage(listener: (data: string | Uint8Array | ArrayBuffer) => void): void
  onClose(listener: (event: RelaySocketCloseEvent) => void): void
  onError(listener: (event: RelaySocketErrorEvent) => void): void
}

export type RelaySocketFactory = (
  url: string,
  options: { readonly headers: Readonly<Record<string, string>> },
) => RelaySocket

/** Creates a `RelaySocket` backed by Bun's native outbound `WebSocket` client. */
export const createBunRelaySocket: RelaySocketFactory = (url, options) => {
  const ws = new WebSocket(url, { headers: { ...options.headers } })
  return {
    get readyState() {
      return ws.readyState
    },
    get bufferedAmount() {
      return ws.bufferedAmount
    },
    send(data) {
      ws.send(data)
    },
    close(code, reason) {
      ws.close(code, reason)
    },
    onOpen(listener) {
      ws.addEventListener("open", () => listener())
    },
    onMessage(listener) {
      ws.addEventListener("message", (event) => {
        const data = event.data
        if (typeof data === "string" || data instanceof Uint8Array || data instanceof ArrayBuffer) {
          listener(data)
        }
      })
    },
    onClose(listener) {
      ws.addEventListener("close", (event) => listener({ code: event.code, reason: event.reason }))
    },
    onError(listener) {
      ws.addEventListener("error", (event) => {
        const message =
          "message" in event && typeof (event as { message?: unknown }).message === "string"
            ? (event as { message: string }).message
            : "error" in event && (event as { error?: unknown }).error instanceof Error
              ? ((event as { error: Error }).error.message)
              : undefined
        listener({ ...(message === undefined ? {} : { message }) })
      })
    },
  }
}

export interface RelayClientOptions {
  readonly db: Database
  readonly connectionName?: string
  readonly url: string
  readonly token: Redacted.Redacted<string>
  readonly serverRevision: string
  readonly handlers: Handlers
  readonly onClose?: (connection: Connection) => void
  readonly onInternalError?: (method: string, failure: unknown) => void
  readonly retainedOriginal?: WebSocketServerOptions["retainedOriginal"]
  readonly stagedUploadOriginal?: WebSocketServerOptions["stagedUploadOriginal"]
  readonly maxConcurrentStreams: number
  readonly maxFrameBytes: number
  readonly reconnectMaxMs: number
  readonly maxConcurrentHttp?: number
  readonly maxStreamOutboundFrames?: number
  readonly maxTunnelOutboundBytes?: number
  readonly handshakeTimeoutMs?: number
  readonly pongTimeoutMs?: number
  readonly reconnectBaseMs?: number
  readonly connectSocket?: RelaySocketFactory
  readonly now?: () => number
  readonly random?: () => number
  readonly yieldChunk?: () => Promise<void>
}

export type RelayClientStatus = "idle" | "connecting" | "connected" | "reconnecting" | "rejected" | "stopped"

export interface RelayClientSnapshot {
  readonly status: RelayClientStatus
  readonly rejectionCode: RelayRejectionCode | "upgrade_refused" | null
  readonly activeStreams: number
  readonly activeHttp: number
  readonly reconnectAttempts: number
}

interface OutboundEntry {
  readonly raw: string
  readonly bytes: number
  readonly streamId?: string
  readonly requestId?: string
}

interface VirtualStream {
  readonly streamId: string
  readonly connection: Connection
  readonly principal: Sender
  queuedFrames: number
  closed: boolean
}

interface ActiveHttpTransfer {
  readonly requestId: string
  canceled: boolean
}

interface ActiveTunnel {
  readonly id: string
  readonly socket: RelaySocket
  welcomed: boolean
  tornDown: boolean
  harnessRecordId: string
  effectiveMaxFrameBytes: number
  effectiveMaxStreams: number
  httpChunkBytes: number
  heartbeatIntervalMs: number
  handshakeTimer: ReturnType<typeof setTimeout> | null
  idlePingTimer: ReturnType<typeof setTimeout> | null
  pongTimer: ReturnType<typeof setTimeout> | null
  pendingPingId: string | null
  drainScheduled: boolean
  drainRetryTimer: ReturnType<typeof setTimeout> | null
  outboundQueue: Array<OutboundEntry>
  queuedBytes: number
  readonly streams: Map<string, VirtualStream>
  readonly activeHttp: Map<string, ActiveHttpTransfer>
  connectSpan: ReturnType<typeof startSpan> | null
  connectOutcomeRecorded: boolean
}

const rejectionErrorClass = (code: RelayRejectionCode): ErrorClass => {
  switch (code) {
    case "unauthorized":
      return "relay_unauthorized"
    case "revoked":
      return "relay_revoked"
    case "harness_mismatch":
      return "relay_harness_mismatch"
    case "unsupported_version":
      return "relay_unsupported_version"
  }
}

const upgradeRejectionStatus = (event: RelaySocketErrorEvent): 401 | 403 | null => {
  if (event.upgradeStatus === 401 || event.upgradeStatus === 403) return event.upgradeStatus
  if (event.message === undefined) return null
  const match = /(?:status code|unexpected server response|HTTP):\s*(401|403)\b/i.exec(event.message)
  if (match === null) return null
  return match[1] === "403" ? 403 : 401
}

const httpRouteOf = (path: string): "identity" | "content" | "upload" | "other" => {
  if (path === OWNER_IDENTITY_PATH) return "identity"
  if (path.startsWith(`${RETAINED_CONTENT_PATH}/`)) return "content"
  if (path.startsWith(`${STAGED_UPLOAD_CONTENT_PATH}/`)) return "upload"
  return "other"
}

const httpOutcomeOf = (status: number): "ok" | "not_found" | "conflict" | "overloaded" | "failed" => {
  if (status === 200) return "ok"
  if (status === 404) return "not_found"
  if (status === 409) return "conflict"
  if (status === 503) return "overloaded"
  return "failed"
}

const rawByteLength = (data: string | Uint8Array | ArrayBuffer): number =>
  typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.byteLength

const rawToText = (data: string | Uint8Array | ArrayBuffer): string =>
  typeof data === "string"
    ? data
    : new TextDecoder().decode(data instanceof ArrayBuffer ? new Uint8Array(data) : data)

/**
 * In-process multiplexed outbound WebSocket relay client.
 * Connects to a relay hub using bearer authentication, binds isolated virtual
 * `Connection` instances synchronously onto `SessionHub` handlers, proxies
 * allowlisted virtual HTTP GET endpoints, and enforces bounded queues,
 * liveness heartbeats, transient reconnect backoff, and permanent revocation.
 */
export class RelayClient {
  private readonly connectSocket: RelaySocketFactory
  private readonly now: () => number
  private readonly random: () => number
  private readonly yieldChunk: () => Promise<void>
  private readonly handshakeTimeoutMs: number
  private readonly reconnectBaseMs: number
  private readonly maxConcurrentHttp: number
  private readonly maxStreamOutboundFrames: number
  private readonly maxTunnelOutboundBytes: number
  private readonly drainHighWaterBytes: number

  private status: RelayClientStatus = "idle"
  private rejectionCode: RelayRejectionCode | "upgrade_refused" | null = null
  private stopped = false
  private permanentlyRejected = false
  private reconnectAttempts = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private activeTunnel: ActiveTunnel | null = null

  constructor(private readonly options: RelayClientOptions) {
    if (!Number.isInteger(options.maxFrameBytes) || options.maxFrameBytes < RELAY_MIN_MAX_FRAME_BYTES) {
      throw new RangeError(`maxFrameBytes must be an integer >= ${RELAY_MIN_MAX_FRAME_BYTES}`)
    }
    this.connectSocket = options.connectSocket ?? createBunRelaySocket
    this.now = options.now ?? Date.now
    this.random = options.random ?? Math.random
    this.yieldChunk = options.yieldChunk ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS
    this.maxConcurrentHttp = options.maxConcurrentHttp ?? RELAY_MAX_CONCURRENT_HTTP
    this.maxStreamOutboundFrames = options.maxStreamOutboundFrames ?? RELAY_MAX_STREAM_OUTBOUND_FRAMES
    this.maxTunnelOutboundBytes = options.maxTunnelOutboundBytes ?? RELAY_MAX_TUNNEL_OUTBOUND_BYTES
    this.drainHighWaterBytes = Math.min(options.maxFrameBytes, Math.max(1, Math.floor(this.maxTunnelOutboundBytes / 2)))
  }

  /** Returns a read-only diagnostic snapshot of current relay client state. */
  state(): RelayClientSnapshot {
    return {
      status: this.status,
      rejectionCode: this.rejectionCode,
      activeStreams: this.activeTunnel?.streams.size ?? 0,
      activeHttp: this.activeTunnel?.activeHttp.size ?? 0,
      reconnectAttempts: this.reconnectAttempts,
    }
  }

  /** Starts the outbound relay client; safe to call once. */
  start(): void {
    if (this.stopped || this.permanentlyRejected || this.activeTunnel !== null || this.reconnectTimer !== null) return
    this.openTunnel()
  }

  /** Stops the relay client cleanly, closing any active tunnel with code `1001`. */
  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    this.status = "stopped"
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    const tunnel = this.activeTunnel
    if (tunnel !== null) {
      this.teardownTunnel(tunnel, {
        closeCode: GOING_AWAY,
        closeReason: "the server is stopping",
        reconnect: false,
      })
    }
  }

  private openTunnel(): void {
    if (this.stopped || this.permanentlyRejected) return
    this.status = "connecting"
    const connectSpan = startSpan("ashe_agent.relay.connect", {})
    let socket: RelaySocket
    try {
      socket = this.connectSocket(this.options.url, {
        headers: { Authorization: `Bearer ${Redacted.value(this.options.token)}` },
      })
    } catch {
      endSpan(connectSpan, { "ashe_agent.relay.connect.outcome": "failed" }, "relay_disconnected")
      countOne("ashe_agent.relay.connections", {
        "ashe_agent.relay.connect.outcome": "failed",
        "error.type": "relay_disconnected",
      })
      emitLog("ashe_agent.relay.disconnected", { "error.type": "relay_disconnected" })
      this.scheduleReconnect()
      return
    }

    const tunnel: ActiveTunnel = {
      id: crypto.randomUUID(),
      socket,
      welcomed: false,
      tornDown: false,
      harnessRecordId: "",
      effectiveMaxFrameBytes: this.options.maxFrameBytes,
      effectiveMaxStreams: this.options.maxConcurrentStreams,
      httpChunkBytes: computeRelayHttpChunkBytes(this.options.maxFrameBytes),
      heartbeatIntervalMs: 30_000,
      handshakeTimer: null,
      idlePingTimer: null,
      pongTimer: null,
      pendingPingId: null,
      drainScheduled: false,
      drainRetryTimer: null,
      outboundQueue: [],
      queuedBytes: 0,
      streams: new Map(),
      activeHttp: new Map(),
      connectSpan,
      connectOutcomeRecorded: false,
    }
    this.activeTunnel = tunnel

    tunnel.handshakeTimer = setTimeout(() => {
      if (tunnel.tornDown || tunnel.welcomed) return
      this.failTunnel(tunnel, POLICY_VIOLATION, "relay handshake timed out", "relay_protocol_error")
    }, this.handshakeTimeoutMs)

    socket.onOpen(() => {
      if (tunnel.tornDown) return
      const hello: RelayFrame = {
        type: "relay.hello",
        relayVersion: RELAY_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        supportedVersions: [...PROTOCOL_VERSIONS],
        harnessId: harnessIdentity(this.options.db),
        serverRevision: this.options.serverRevision,
        capabilities: HARNESS_CAPABILITIES,
      }
      this.enqueue(tunnel, hello)
    })

    socket.onMessage((raw) => {
      if (tunnel.tornDown) return
      this.handleInbound(tunnel, raw)
    })

    socket.onError((event) => {
      if (tunnel.tornDown) return
      const rejectedStatus = upgradeRejectionStatus(event)
      if (!tunnel.welcomed && rejectedStatus !== null) {
        this.handlePermanentRejection(tunnel, "upgrade_refused", "relay_unauthorized")
      }
    })

    socket.onClose(() => {
      if (tunnel.tornDown) return
      const errorClass: ErrorClass = "relay_disconnected"
      this.recordConnectOutcome(tunnel, "failed", errorClass)
      emitLog("ashe_agent.relay.disconnected", { "error.type": errorClass })
      this.teardownTunnel(tunnel, { reconnect: true })
    })
  }

  private recordConnectOutcome(
    tunnel: ActiveTunnel,
    outcome: "connected" | "rejected" | "failed",
    errorClass?: ErrorClass,
  ): void {
    if (tunnel.connectOutcomeRecorded) return
    tunnel.connectOutcomeRecorded = true
    if (tunnel.connectSpan !== null) {
      endSpan(tunnel.connectSpan, { "ashe_agent.relay.connect.outcome": outcome }, errorClass)
      tunnel.connectSpan = null
    }
    countOne("ashe_agent.relay.connections", {
      "ashe_agent.relay.connect.outcome": outcome,
      ...(errorClass === undefined ? {} : { "error.type": errorClass }),
    })
  }

  private handlePermanentRejection(
    tunnel: ActiveTunnel,
    code: RelayRejectionCode | "upgrade_refused",
    errorClass: ErrorClass,
  ): void {
    this.permanentlyRejected = true
    this.rejectionCode = code
    this.status = "rejected"
    this.recordConnectOutcome(tunnel, "rejected", errorClass)
    emitLog("ashe_agent.relay.rejected", { "error.type": errorClass })
    this.teardownTunnel(tunnel, {
      closeCode: POLICY_VIOLATION,
      closeReason: code === "upgrade_refused" ? "relay upgrade refused" : code,
      reconnect: false,
    })
  }

  private failTunnel(tunnel: ActiveTunnel, closeCode: number, closeReason: string, errorClass: ErrorClass): void {
    if (tunnel.tornDown) return
    if (!tunnel.welcomed) this.recordConnectOutcome(tunnel, "failed", errorClass)
    emitLog("ashe_agent.relay.disconnected", { "error.type": errorClass })
    this.teardownTunnel(tunnel, { closeCode, closeReason, reconnect: true })
  }

  private teardownTunnel(
    tunnel: ActiveTunnel,
    action: { readonly closeCode?: number; readonly closeReason?: string; readonly reconnect: boolean },
  ): void {
    if (tunnel.tornDown) return
    tunnel.tornDown = true
    if (this.activeTunnel === tunnel) this.activeTunnel = null

    if (tunnel.handshakeTimer !== null) {
      clearTimeout(tunnel.handshakeTimer)
      tunnel.handshakeTimer = null
    }
    if (tunnel.idlePingTimer !== null) {
      clearTimeout(tunnel.idlePingTimer)
      tunnel.idlePingTimer = null
    }
    if (tunnel.pongTimer !== null) {
      clearTimeout(tunnel.pongTimer)
      tunnel.pongTimer = null
    }
    if (tunnel.drainRetryTimer !== null) {
      clearTimeout(tunnel.drainRetryTimer)
      tunnel.drainRetryTimer = null
    }

    if (tunnel.connectSpan !== null && !tunnel.connectOutcomeRecorded) {
      tunnel.connectOutcomeRecorded = true
      endSpan(tunnel.connectSpan, { "ashe_agent.relay.connect.outcome": "failed" })
      tunnel.connectSpan = null
    }

    tunnel.outboundQueue = []
    tunnel.queuedBytes = 0

    for (const stream of tunnel.streams.values()) {
      stream.closed = true
      this.options.onClose?.(stream.connection)
    }
    tunnel.streams.clear()

    for (const transfer of tunnel.activeHttp.values()) {
      transfer.canceled = true
    }
    tunnel.activeHttp.clear()

    if (
      action.closeCode !== undefined &&
      (tunnel.socket.readyState === WebSocket.CONNECTING || tunnel.socket.readyState === WebSocket.OPEN)
    ) {
      try {
        tunnel.socket.close(action.closeCode, action.closeReason?.slice(0, 120))
      } catch {
        // Ignore close errors on an already closing transport.
      }
    }

    if (action.reconnect && !this.stopped && !this.permanentlyRejected) {
      this.scheduleReconnect()
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.permanentlyRejected || this.reconnectTimer !== null) return
    this.status = "reconnecting"
    const delay = computeReconnectDelayMs(
      this.reconnectAttempts,
      this.options.reconnectMaxMs,
      this.random,
      this.reconnectBaseMs,
    )
    this.reconnectAttempts += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.openTunnel()
    }, delay)
  }

  private armIdlePing(tunnel: ActiveTunnel): void {
    if (tunnel.tornDown || !tunnel.welcomed) return
    if (tunnel.idlePingTimer !== null) clearTimeout(tunnel.idlePingTimer)
    tunnel.idlePingTimer = setTimeout(() => {
      tunnel.idlePingTimer = null
      if (tunnel.tornDown || !tunnel.welcomed || tunnel.pendingPingId !== null) return
      const pingId = crypto.randomUUID()
      tunnel.pendingPingId = pingId
      this.enqueue(tunnel, { type: "relay.ping", id: pingId, sentAt: this.now() })
      const pongDeadline = this.options.pongTimeoutMs ?? Math.min(tunnel.heartbeatIntervalMs, DEFAULT_HANDSHAKE_TIMEOUT_MS)
      tunnel.pongTimer = setTimeout(() => {
        tunnel.pongTimer = null
        if (tunnel.tornDown || tunnel.pendingPingId !== pingId) return
        this.failTunnel(tunnel, GOING_AWAY, "relay heartbeat timed out", "relay_disconnected")
      }, pongDeadline)
    }, tunnel.heartbeatIntervalMs)
  }

  private handleInbound(tunnel: ActiveTunnel, raw: string | Uint8Array | ArrayBuffer): void {
    if (rawByteLength(raw) > tunnel.effectiveMaxFrameBytes) {
      this.failTunnel(tunnel, POLICY_VIOLATION, "inbound relay frame exceeds maxFrameBytes", "relay_protocol_error")
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawToText(raw))
    } catch {
      this.failTunnel(tunnel, POLICY_VIOLATION, "inbound relay frame is not valid JSON", "relay_protocol_error")
      return
    }

    const decoded = decodeRelayFrame(parsed)
    if (Result.isFailure(decoded)) {
      this.failTunnel(tunnel, POLICY_VIOLATION, "malformed relay frame", "relay_protocol_error")
      return
    }

    const frame = decoded.success
    if (!tunnel.welcomed) {
      this.handleHandshakeFrame(tunnel, frame)
      return
    }

    // Any valid frame on an active tunnel demonstrates liveness.
    this.armIdlePing(tunnel)

    switch (frame.type) {
      case "relay.ping":
        this.enqueue(tunnel, { type: "relay.pong", id: frame.id, sentAt: frame.sentAt })
        return
      case "relay.pong":
        if (tunnel.pendingPingId !== null && frame.id === tunnel.pendingPingId) {
          tunnel.pendingPingId = null
          if (tunnel.pongTimer !== null) {
            clearTimeout(tunnel.pongTimer)
            tunnel.pongTimer = null
          }
        }
        return
      case "relay.stream.open":
        this.handleStreamOpen(tunnel, frame.streamId, frame.principalLabel)
        return
      case "relay.stream.data":
        this.handleStreamData(tunnel, frame.streamId, frame.payload)
        return
      case "relay.stream.close":
        this.closeStreamLocal(tunnel, frame.streamId)
        return
      case "relay.http.request":
        this.handleHttpRequest(tunnel, frame.requestId, frame.path)
        return
      case "relay.http.cancel":
        this.cancelHttp(tunnel, frame.requestId)
        return
      case "relay.rejected":
        this.handlePermanentRejection(tunnel, frame.code, rejectionErrorClass(frame.code))
        return
      case "relay.hello":
      case "relay.welcome":
      case "relay.http.response":
      case "relay.http.chunk":
        this.failTunnel(tunnel, POLICY_VIOLATION, `unexpected hub frame ${frame.type}`, "relay_protocol_error")
        return
    }
  }

  private handleHandshakeFrame(tunnel: ActiveTunnel, frame: RelayFrame): void {
    if (tunnel.handshakeTimer !== null) {
      clearTimeout(tunnel.handshakeTimer)
      tunnel.handshakeTimer = null
    }
    if (frame.type === "relay.rejected") {
      this.handlePermanentRejection(tunnel, frame.code, rejectionErrorClass(frame.code))
      return
    }
    if (frame.type !== "relay.welcome") {
      this.failTunnel(tunnel, POLICY_VIOLATION, "expected relay.welcome", "relay_protocol_error")
      return
    }
    if (frame.maxFrameBytes < RELAY_MIN_MAX_FRAME_BYTES) {
      this.failTunnel(
        tunnel,
        POLICY_VIOLATION,
        `relay.welcome maxFrameBytes below minimum ${RELAY_MIN_MAX_FRAME_BYTES}`,
        "relay_protocol_error",
      )
      return
    }
    tunnel.welcomed = true
    tunnel.harnessRecordId = frame.harnessRecordId
    tunnel.effectiveMaxFrameBytes = Math.min(this.options.maxFrameBytes, frame.maxFrameBytes)
    tunnel.effectiveMaxStreams = Math.min(this.options.maxConcurrentStreams, frame.maxConcurrentStreams)
    tunnel.httpChunkBytes = computeRelayHttpChunkBytes(tunnel.effectiveMaxFrameBytes)
    tunnel.heartbeatIntervalMs = frame.heartbeatIntervalMs
    this.reconnectAttempts = 0
    this.status = "connected"
    this.recordConnectOutcome(tunnel, "connected")
    this.armIdlePing(tunnel)
  }

  private handleStreamOpen(tunnel: ActiveTunnel, streamId: string, principalLabel: string): void {
    if (tunnel.streams.has(streamId)) {
      this.failTunnel(tunnel, POLICY_VIOLATION, "duplicate relay streamId", "relay_protocol_error")
      return
    }
    if (tunnel.streams.size >= tunnel.effectiveMaxStreams) {
      countOne("ashe_agent.relay.streams", { "ashe_agent.relay.stream.action": "rejected" })
      this.enqueue(tunnel, {
        type: "relay.stream.close",
        streamId,
        code: "stream_limit_exceeded",
        reason: "concurrent stream limit exceeded",
      })
      return
    }
    const connectionName = this.options.connectionName ?? "default"
    const principal: Sender = {
      kind: "relay",
      relayId: tunnel.harnessRecordId,
      connectionName,
      label: principalLabel,
    }
    const connection: Connection = {
      id: `remote:${connectionName}:${tunnel.id}:${streamId}`,
      principal,
      authenticating: false,
      deadline: null,
    }
    tunnel.streams.set(streamId, {
      streamId,
      connection,
      principal,
      queuedFrames: 0,
      closed: false,
    })
    countOne("ashe_agent.relay.streams", { "ashe_agent.relay.stream.action": "open" })
  }

  private closeStreamLocal(tunnel: ActiveTunnel, streamId: string): void {
    const stream = tunnel.streams.get(streamId)
    if (stream === undefined) return
    stream.closed = true
    tunnel.streams.delete(streamId)
    this.pruneQueuedFrames(tunnel, (entry) => entry.streamId === streamId)
    stream.queuedFrames = 0
    countOne("ashe_agent.relay.streams", { "ashe_agent.relay.stream.action": "close" })
    this.options.onClose?.(stream.connection)
  }

  private closeStreamWithNotification(tunnel: ActiveTunnel, streamId: string, code: string, reason: string): void {
    this.closeStreamLocal(tunnel, streamId)
    if (!tunnel.tornDown) {
      this.enqueue(tunnel, { type: "relay.stream.close", streamId, code, reason })
    }
  }

  private handleStreamData(tunnel: ActiveTunnel, streamId: string, payload: unknown): void {
    const stream = tunnel.streams.get(streamId)
    if (stream === undefined) {
      this.enqueue(tunnel, {
        type: "relay.stream.close",
        streamId,
        code: "unknown_stream",
        reason: "stream is not open",
      })
      return
    }
    const request = decodeProtocolRequest(payload)
    if (Result.isFailure(request)) {
      const id = (payload as { id?: unknown } | null | undefined)?.id
      const replyId = typeof id === "string" || Number.isInteger(id) ? (id as RequestId) : null
      this.enqueueStreamData(tunnel, stream, {
        jsonrpc: "2.0",
        id: replyId,
        error: { code: ErrorCode.invalidRequest, message: "the message is not a JSON-RPC 2.0 request" },
      })
      return
    }
    void traceProtocolRequest(request.success, () =>
      dispatchAuthenticatedRequest(request.success, {
        db: this.options.db,
        connection: stream.connection,
        principal: stream.principal,
        handlers: this.options.handlers,
        send: (message) => this.enqueueStreamData(tunnel, stream, message),
        isOpen: () => !tunnel.tornDown && !stream.closed,
        ...(this.options.onInternalError === undefined ? {} : { onInternalError: this.options.onInternalError }),
      }),
    )
  }

  private enqueueStreamData(tunnel: ActiveTunnel, stream: VirtualStream, payload: unknown): void {
    if (tunnel.tornDown || stream.closed) return
    this.enqueue(tunnel, { type: "relay.stream.data", streamId: stream.streamId, payload }, stream.streamId)
  }

  private handleHttpRequest(tunnel: ActiveTunnel, requestId: string, path: string): void {
    if (tunnel.activeHttp.has(requestId)) {
      this.failTunnel(tunnel, POLICY_VIOLATION, "duplicate relay http requestId", "relay_protocol_error")
      return
    }
    const route = httpRouteOf(path)
    if (tunnel.activeHttp.size >= this.maxConcurrentHttp) {
      const span = startSpan("ashe_agent.relay.http", {
        "ashe_agent.relay.http.route": route,
        "ashe_agent.relay.http.outcome": "overloaded",
      })
      endSpan(span)
      countOne("ashe_agent.relay.http.requests", {
        "ashe_agent.relay.http.route": route,
        "ashe_agent.relay.http.outcome": "overloaded",
      })
      const body = new TextEncoder().encode(
        JSON.stringify({ code: "service_unavailable", message: "too many concurrent relay HTTP requests" }),
      )
      this.enqueue(
        tunnel,
        {
          type: "relay.http.response",
          requestId,
          status: 503,
          headers: { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" },
        },
        undefined,
        requestId,
      )
      this.enqueue(
        tunnel,
        {
          type: "relay.http.chunk",
          requestId,
          seq: 0,
          dataBase64: Buffer.from(body).toString("base64"),
          eof: true,
        },
        undefined,
        requestId,
      )
      return
    }

    const transfer: ActiveHttpTransfer = { requestId, canceled: false }
    tunnel.activeHttp.set(requestId, transfer)
    void this.streamHttpTransfer(tunnel, transfer, path, route)
  }

  private async streamHttpTransfer(
    tunnel: ActiveTunnel,
    transfer: ActiveHttpTransfer,
    path: string,
    route: "identity" | "content" | "upload" | "other",
  ): Promise<void> {
    const span = startSpan("ashe_agent.relay.http", { "ashe_agent.relay.http.route": route })
    let outcome: "ok" | "not_found" | "conflict" | "overloaded" | "canceled" | "failed" = "failed"
    let errorClass: ErrorClass | undefined
    try {
      const connectionName = this.options.connectionName ?? "default"
      const result = dispatchAuthorizedGet(
        path,
        {
          principal: { kind: "relay", relayId: tunnel.harnessRecordId, connectionName, label: "relay" },
          credentialExpiresAt: null,
        },
        {
          db: this.options.db,
          retainedOriginal: this.options.retainedOriginal,
          stagedUploadOriginal: this.options.stagedUploadOriginal,
        },
      )
      outcome = httpOutcomeOf(result.status)
      if (tunnel.tornDown || transfer.canceled) {
        outcome = "canceled"
        return
      }
      this.enqueue(
        tunnel,
        {
          type: "relay.http.response",
          requestId: transfer.requestId,
          status: result.status,
          headers: result.headers,
        },
        undefined,
        transfer.requestId,
      )
      if (result.body.byteLength === 0) {
        if (tunnel.tornDown || transfer.canceled) {
          outcome = "canceled"
          return
        }
        this.enqueue(
          tunnel,
          {
            type: "relay.http.chunk",
            requestId: transfer.requestId,
            seq: 0,
            dataBase64: "",
            eof: true,
          },
          undefined,
          transfer.requestId,
        )
        return
      }
      let offset = 0
      let seq = 0
      while (offset < result.body.byteLength) {
        if (tunnel.tornDown || transfer.canceled) {
          outcome = "canceled"
          return
        }
        const end = Math.min(offset + tunnel.httpChunkBytes, result.body.byteLength)
        const slice = result.body.subarray(offset, end)
        const eof = end >= result.body.byteLength
        this.enqueue(
          tunnel,
          {
            type: "relay.http.chunk",
            requestId: transfer.requestId,
            seq,
            dataBase64: Buffer.from(slice).toString("base64"),
            eof,
          },
          undefined,
          transfer.requestId,
        )
        offset = end
        seq += 1
        if (!eof) {
          await this.yieldChunk()
        }
      }
    } catch (failure) {
      outcome = "failed"
      errorClass = "internal"
      this.options.onInternalError?.("relay.http.request", failure)
      if (!tunnel.tornDown && !transfer.canceled) {
        const body = new TextEncoder().encode(JSON.stringify({ code: "internal_error", message: "internal error" }))
        this.enqueue(
          tunnel,
          {
            type: "relay.http.response",
            requestId: transfer.requestId,
            status: 500,
            headers: { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" },
          },
          undefined,
          transfer.requestId,
        )
        this.enqueue(
          tunnel,
          {
            type: "relay.http.chunk",
            requestId: transfer.requestId,
            seq: 0,
            dataBase64: Buffer.from(body).toString("base64"),
            eof: true,
          },
          undefined,
          transfer.requestId,
        )
      }
    } finally {
      if (tunnel.activeHttp.get(transfer.requestId) === transfer) {
        tunnel.activeHttp.delete(transfer.requestId)
      }
      endSpan(span, { "ashe_agent.relay.http.outcome": outcome }, errorClass)
      countOne("ashe_agent.relay.http.requests", {
        "ashe_agent.relay.http.route": route,
        "ashe_agent.relay.http.outcome": outcome,
      })
    }
  }

  private cancelHttp(tunnel: ActiveTunnel, requestId: string): void {
    const transfer = tunnel.activeHttp.get(requestId)
    if (transfer === undefined) return
    transfer.canceled = true
    tunnel.activeHttp.delete(requestId)
    this.pruneQueuedFrames(tunnel, (entry) => entry.requestId === requestId)
  }

  private pruneQueuedFrames(tunnel: ActiveTunnel, predicate: (entry: OutboundEntry) => boolean): void {
    if (tunnel.outboundQueue.length === 0) return
    const kept: Array<OutboundEntry> = []
    for (const entry of tunnel.outboundQueue) {
      if (predicate(entry)) {
        tunnel.queuedBytes -= entry.bytes
      } else {
        kept.push(entry)
      }
    }
    tunnel.outboundQueue = kept
  }

  private enqueue(tunnel: ActiveTunnel, frame: RelayFrame, streamId?: string, requestId?: string): void {
    if (tunnel.tornDown) return
    const raw = JSON.stringify(frame)
    const bytes = Buffer.byteLength(raw, "utf8")

    if (bytes > tunnel.effectiveMaxFrameBytes) {
      if (streamId !== undefined) {
        this.closeStreamWithNotification(
          tunnel,
          streamId,
          "frame_too_large",
          "outbound frame exceeds effective maxFrameBytes",
        )
      } else {
        this.failTunnel(tunnel, POLICY_VIOLATION, "outbound frame exceeds effective maxFrameBytes", "relay_protocol_error")
      }
      return
    }

    if (streamId !== undefined) {
      const stream = tunnel.streams.get(streamId)
      if (stream === undefined || stream.closed) return
      if (stream.queuedFrames >= this.maxStreamOutboundFrames) {
        this.closeStreamWithNotification(tunnel, streamId, "backpressure", "stream outbound queue exceeded")
        return
      }
      stream.queuedFrames += 1
    }

    if (tunnel.queuedBytes + tunnel.socket.bufferedAmount + bytes > this.maxTunnelOutboundBytes) {
      if (streamId !== undefined) {
        const stream = tunnel.streams.get(streamId)
        if (stream !== undefined) stream.queuedFrames = Math.max(0, stream.queuedFrames - 1)
      }
      this.failTunnel(tunnel, POLICY_VIOLATION, "tunnel outbound queue exceeded", "relay_disconnected")
      return
    }

    tunnel.outboundQueue.push({
      raw,
      bytes,
      ...(streamId === undefined ? {} : { streamId }),
      ...(requestId === undefined ? {} : { requestId }),
    })
    tunnel.queuedBytes += bytes
    this.scheduleDrain(tunnel)
  }

  private scheduleDrain(tunnel: ActiveTunnel): void {
    if (tunnel.tornDown || tunnel.drainScheduled) return
    tunnel.drainScheduled = true
    queueMicrotask(() => {
      tunnel.drainScheduled = false
      this.drain(tunnel)
    })
  }

  private drain(tunnel: ActiveTunnel): void {
    if (tunnel.tornDown || tunnel.socket.readyState !== WebSocket.OPEN) return
    while (tunnel.outboundQueue.length > 0) {
      if (tunnel.socket.bufferedAmount > this.maxTunnelOutboundBytes) {
        this.failTunnel(tunnel, POLICY_VIOLATION, "tunnel outbound queue exceeded", "relay_disconnected")
        return
      }
      if (tunnel.socket.bufferedAmount > 0 && tunnel.socket.bufferedAmount >= this.drainHighWaterBytes) {
        if (tunnel.drainRetryTimer === null) {
          tunnel.drainRetryTimer = setTimeout(() => {
            tunnel.drainRetryTimer = null
            this.drain(tunnel)
          }, DRAIN_RETRY_MS)
        }
        return
      }
      const entry = tunnel.outboundQueue.shift()!
      tunnel.queuedBytes = Math.max(0, tunnel.queuedBytes - entry.bytes)
      if (entry.streamId !== undefined) {
        const stream = tunnel.streams.get(entry.streamId)
        if (stream !== undefined) stream.queuedFrames = Math.max(0, stream.queuedFrames - 1)
      }
      try {
        tunnel.socket.send(entry.raw)
      } catch {
        this.failTunnel(tunnel, GOING_AWAY, "relay socket write failed", "relay_disconnected")
        return
      }
    }
  }
}

export const startRelayClient = (options: RelayClientOptions): RelayClient => {
  const client = new RelayClient(options)
  client.start()
  return client
}
