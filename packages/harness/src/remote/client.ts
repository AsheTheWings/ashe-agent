import type { Database } from "bun:sqlite"
import { Redacted, Result } from "effect"
import {
  BROWSER_LIVE_PATH_PREFIX,
  computeRemoteHttpChunkBytes,
  computeRemoteWsChunkBytes,
  decodeRemoteFrame,
  ErrorCode,
  OWNER_IDENTITY_PATH,
  PROTOCOL_VERSION,
  PROTOCOL_VERSIONS,
  REMOTE_MAX_CONCURRENT_HTTP,
  REMOTE_MAX_CONCURRENT_WS,
  REMOTE_MAX_TUNNEL_OUTBOUND_BYTES,
  REMOTE_MIN_MAX_FRAME_BYTES,
  REMOTE_PROTOCOL_VERSION,
  RETAINED_CONTENT_PATH,
  STAGED_UPLOAD_CONTENT_PATH,
  type RemoteFrame,
  type RemoteRejectionCode,
  type RequestId,
  type Sender,
} from "@ashe-agent/protocol"
import {
  decodeProtocolRequest,
  dispatchAuthenticatedRequest,
  dispatchAuthorizedGet,
  HARNESS_CAPABILITIES,
  parseBrowserLivePath,
  parseBrowserVncPath,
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

export interface RemoteSocketCloseEvent {
  readonly code: number
  readonly reason: string
}

export interface RemoteSocketErrorEvent {
  readonly message?: string
  readonly upgradeStatus?: number
}

/** Minimal WebSocket transport surface used by `RemoteClient`, allowing both Bun `WebSocket` and in-process fakes. */
export interface RemoteSocket {
  readonly readyState: number
  readonly bufferedAmount: number
  send(data: string): void
  close(code?: number, reason?: string): void
  onOpen(listener: () => void): void
  onMessage(listener: (data: string | Uint8Array | ArrayBuffer) => void): void
  onClose(listener: (event: RemoteSocketCloseEvent) => void): void
  onError(listener: (event: RemoteSocketErrorEvent) => void): void
}

export type RemoteSocketFactory = (
  url: string,
  options: { readonly headers: Readonly<Record<string, string>> },
) => RemoteSocket

/** Creates a `RemoteSocket` backed by Bun's native outbound `WebSocket` client. */
export const createBunRemoteSocket: RemoteSocketFactory = (url, options) => {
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
              ? (event as { error: Error }).error.message
              : undefined
        listener({ ...(message === undefined ? {} : { message }) })
      })
    },
  }
}

export interface RemoteClientOptions {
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
  readonly browserLiveStream?: WebSocketServerOptions["browserLiveStream"]
  readonly browserVncSocket?: WebSocketServerOptions["browserVncSocket"]
  readonly maxFrameBytes: number
  readonly reconnectMaxMs: number
  readonly maxConcurrentHttp?: number
  readonly maxConcurrentWs?: number
  readonly maxTunnelOutboundBytes?: number
  readonly handshakeTimeoutMs?: number
  readonly pongTimeoutMs?: number
  readonly reconnectBaseMs?: number
  readonly connectSocket?: RemoteSocketFactory
  readonly now?: () => number
  readonly random?: () => number
  readonly yieldChunk?: () => Promise<void>
}

export type RemoteClientStatus = "idle" | "connecting" | "connected" | "reconnecting" | "rejected" | "stopped"

export interface RemoteClientSnapshot {
  readonly status: RemoteClientStatus
  readonly rejectionCode: RemoteRejectionCode | "upgrade_refused" | null
  readonly activeHttp: number
  readonly reconnectAttempts: number
}

interface OutboundEntry {
  readonly raw: string
  readonly bytes: number
  readonly requestId?: string
}

interface ActiveHttpTransfer {
  readonly requestId: string
  canceled: boolean
  readonly abort: AbortController
}

const MAX_WS_PENDING_BYTES = 1024 * 1024

interface ActiveWsTunnel {
  readonly id: string
  readonly upstream: WebSocket
  pending: Array<string | Uint8Array>
  pendingBytes: number
  closed: boolean
}

const safeTunnelCloseCode = (code: number | undefined, fallback = 1000): number => {
  if (code === undefined || !Number.isInteger(code)) return fallback
  if (code === 1000) return 1000
  if (code >= 1001 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) return code
  if (code >= 3000 && code <= 4999) return code
  return fallback
}

interface ActiveConnection {
  readonly id: string
  readonly socket: RemoteSocket
  welcomed: boolean
  tornDown: boolean
  harnessRecordId: string
  connection: Connection | null
  principal: Sender | null
  effectiveMaxFrameBytes: number
  httpChunkBytes: number
  wsChunkBytes: number
  heartbeatIntervalMs: number
  handshakeTimer: ReturnType<typeof setTimeout> | null
  idlePingTimer: ReturnType<typeof setTimeout> | null
  pongTimer: ReturnType<typeof setTimeout> | null
  pendingPingId: string | null
  drainScheduled: boolean
  drainRetryTimer: ReturnType<typeof setTimeout> | null
  outboundQueue: Array<OutboundEntry>
  queuedBytes: number
  readonly activeHttp: Map<string, ActiveHttpTransfer>
  readonly activeWs: Map<string, ActiveWsTunnel>
  connectSpan: ReturnType<typeof startSpan> | null
  connectOutcomeRecorded: boolean
}

const rejectionErrorClass = (code: RemoteRejectionCode): ErrorClass => {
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

const upgradeRejectionStatus = (event: RemoteSocketErrorEvent): 401 | 403 | null => {
  if (event.upgradeStatus === 401 || event.upgradeStatus === 403) return event.upgradeStatus
  if (event.message === undefined) return null
  const match = /(?:status code|unexpected server response|HTTP):\s*(401|403)\b/i.exec(event.message)
  if (match === null) return null
  return match[1] === "403" ? 403 : 401
}

const httpRouteOf = (path: string): "identity" | "content" | "upload" | "browser" | "other" => {
  if (path === OWNER_IDENTITY_PATH) return "identity"
  if (path.startsWith(`${RETAINED_CONTENT_PATH}/`)) return "content"
  if (path.startsWith(`${STAGED_UPLOAD_CONTENT_PATH}/`)) return "upload"
  if (path.startsWith(`${BROWSER_LIVE_PATH_PREFIX}/`)) return "browser"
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
 * Outbound single-client WebSocket connection to a remote client server.
 * Authenticates with a connector bearer token, binds directly to one
 * `SessionHub` `Connection` and one `Sender` principal, dispatches Protocol v3
 * JSON-RPC over `remote.rpc`, serves bounded virtual HTTP GETs over
 * `remote.http.*`, and enforces heartbeats, bounded queues, transient
 * reconnect backoff, and permanent revocation.
 */
export class RemoteClient {
  private readonly connectSocket: RemoteSocketFactory
  private readonly now: () => number
  private readonly random: () => number
  private readonly yieldChunk: () => Promise<void>
  private readonly handshakeTimeoutMs: number
  private readonly reconnectBaseMs: number
  private readonly maxConcurrentHttp: number
  private readonly maxConcurrentWs: number
  private readonly maxTunnelOutboundBytes: number
  private readonly drainHighWaterBytes: number

  private status: RemoteClientStatus = "idle"
  private rejectionCode: RemoteRejectionCode | "upgrade_refused" | null = null
  private stopped = false
  private permanentlyRejected = false
  private reconnectAttempts = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private activeConnection: ActiveConnection | null = null

  constructor(private readonly options: RemoteClientOptions) {
    if (!Number.isInteger(options.maxFrameBytes) || options.maxFrameBytes < REMOTE_MIN_MAX_FRAME_BYTES) {
      throw new RangeError(`maxFrameBytes must be an integer >= ${REMOTE_MIN_MAX_FRAME_BYTES}`)
    }
    this.connectSocket = options.connectSocket ?? createBunRemoteSocket
    this.now = options.now ?? Date.now
    this.random = options.random ?? Math.random
    this.yieldChunk = options.yieldChunk ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS
    this.maxConcurrentHttp = options.maxConcurrentHttp ?? REMOTE_MAX_CONCURRENT_HTTP
    this.maxConcurrentWs = options.maxConcurrentWs ?? REMOTE_MAX_CONCURRENT_WS
    this.maxTunnelOutboundBytes = options.maxTunnelOutboundBytes ?? REMOTE_MAX_TUNNEL_OUTBOUND_BYTES
    this.drainHighWaterBytes = Math.min(options.maxFrameBytes, Math.max(1, Math.floor(this.maxTunnelOutboundBytes / 2)))
  }

  /** Returns a read-only diagnostic snapshot of current remote client state. */
  state(): RemoteClientSnapshot {
    return {
      status: this.status,
      rejectionCode: this.rejectionCode,
      activeHttp: this.activeConnection?.activeHttp.size ?? 0,
      reconnectAttempts: this.reconnectAttempts,
    }
  }

  /** Starts the outbound remote client; safe to call once. */
  start(): void {
    if (this.stopped || this.permanentlyRejected || this.activeConnection !== null || this.reconnectTimer !== null) return
    this.openConnection()
  }

  /** Stops the remote client cleanly, closing any active connection with code `1001`. */
  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    this.status = "stopped"
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    const active = this.activeConnection
    if (active !== null) {
      this.teardownConnection(active, {
        closeCode: GOING_AWAY,
        closeReason: "the server is stopping",
        reconnect: false,
      })
    }
  }

  private openConnection(): void {
    if (this.stopped || this.permanentlyRejected) return
    this.status = "connecting"
    const connectSpan = startSpan("ashe_agent.relay.connect", {})
    let socket: RemoteSocket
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

    const active: ActiveConnection = {
      id: crypto.randomUUID(),
      socket,
      welcomed: false,
      tornDown: false,
      harnessRecordId: "",
      connection: null,
      principal: null,
      effectiveMaxFrameBytes: this.options.maxFrameBytes,
      httpChunkBytes: computeRemoteHttpChunkBytes(this.options.maxFrameBytes),
      wsChunkBytes: computeRemoteWsChunkBytes(this.options.maxFrameBytes),
      heartbeatIntervalMs: 30_000,
      handshakeTimer: null,
      idlePingTimer: null,
      pongTimer: null,
      pendingPingId: null,
      drainScheduled: false,
      drainRetryTimer: null,
      outboundQueue: [],
      queuedBytes: 0,
      activeHttp: new Map(),
      activeWs: new Map(),
      connectSpan,
      connectOutcomeRecorded: false,
    }
    this.activeConnection = active

    active.handshakeTimer = setTimeout(() => {
      if (active.tornDown || active.welcomed) return
      this.failConnection(active, POLICY_VIOLATION, "remote handshake timed out", "relay_protocol_error")
    }, this.handshakeTimeoutMs)

    socket.onOpen(() => {
      if (active.tornDown) return
      const hello: RemoteFrame = {
        type: "remote.hello",
        remoteVersion: REMOTE_PROTOCOL_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        supportedVersions: [...PROTOCOL_VERSIONS],
        harnessId: harnessIdentity(this.options.db),
        serverRevision: this.options.serverRevision,
        capabilities: HARNESS_CAPABILITIES,
      }
      this.enqueue(active, hello)
    })

    socket.onMessage((raw) => {
      if (active.tornDown) return
      this.handleInbound(active, raw)
    })

    socket.onError((event) => {
      if (active.tornDown) return
      const rejectedStatus = upgradeRejectionStatus(event)
      if (!active.welcomed && rejectedStatus !== null) {
        this.handlePermanentRejection(active, "upgrade_refused", "relay_unauthorized")
      }
    })

    socket.onClose(() => {
      if (active.tornDown) return
      const errorClass: ErrorClass = "relay_disconnected"
      this.recordConnectOutcome(active, "failed", errorClass)
      emitLog("ashe_agent.relay.disconnected", { "error.type": errorClass })
      this.teardownConnection(active, { reconnect: true })
    })
  }

  private recordConnectOutcome(
    active: ActiveConnection,
    outcome: "connected" | "rejected" | "failed",
    errorClass?: ErrorClass,
  ): void {
    if (active.connectOutcomeRecorded) return
    active.connectOutcomeRecorded = true
    if (active.connectSpan !== null) {
      endSpan(active.connectSpan, { "ashe_agent.relay.connect.outcome": outcome }, errorClass)
      active.connectSpan = null
    }
    countOne("ashe_agent.relay.connections", {
      "ashe_agent.relay.connect.outcome": outcome,
      ...(errorClass === undefined ? {} : { "error.type": errorClass }),
    })
  }

  private handlePermanentRejection(
    active: ActiveConnection,
    code: RemoteRejectionCode | "upgrade_refused",
    errorClass: ErrorClass,
  ): void {
    this.permanentlyRejected = true
    this.rejectionCode = code
    this.status = "rejected"
    this.recordConnectOutcome(active, "rejected", errorClass)
    emitLog("ashe_agent.relay.rejected", { "error.type": errorClass })
    this.teardownConnection(active, {
      closeCode: POLICY_VIOLATION,
      closeReason: code === "upgrade_refused" ? "remote upgrade refused" : code,
      reconnect: false,
    })
  }

  private failConnection(active: ActiveConnection, closeCode: number, closeReason: string, errorClass: ErrorClass): void {
    if (active.tornDown) return
    if (!active.welcomed) this.recordConnectOutcome(active, "failed", errorClass)
    emitLog("ashe_agent.relay.disconnected", { "error.type": errorClass })
    this.teardownConnection(active, { closeCode, closeReason, reconnect: true })
  }

  private teardownConnection(
    active: ActiveConnection,
    action: { readonly closeCode?: number; readonly closeReason?: string; readonly reconnect: boolean },
  ): void {
    if (active.tornDown) return
    active.tornDown = true
    if (this.activeConnection === active) this.activeConnection = null

    if (active.handshakeTimer !== null) {
      clearTimeout(active.handshakeTimer)
      active.handshakeTimer = null
    }
    if (active.idlePingTimer !== null) {
      clearTimeout(active.idlePingTimer)
      active.idlePingTimer = null
    }
    if (active.pongTimer !== null) {
      clearTimeout(active.pongTimer)
      active.pongTimer = null
    }
    if (active.drainRetryTimer !== null) {
      clearTimeout(active.drainRetryTimer)
      active.drainRetryTimer = null
    }

    if (active.connectSpan !== null && !active.connectOutcomeRecorded) {
      active.connectOutcomeRecorded = true
      endSpan(active.connectSpan, { "ashe_agent.relay.connect.outcome": "failed" })
      active.connectSpan = null
    }

    active.outboundQueue = []
    active.queuedBytes = 0

    if (active.connection !== null) {
      this.options.onClose?.(active.connection)
      active.connection = null
      active.principal = null
    }

    for (const transfer of active.activeHttp.values()) {
      transfer.canceled = true
      transfer.abort.abort()
    }
    active.activeHttp.clear()

    for (const tunnel of active.activeWs.values()) {
      tunnel.closed = true
      tunnel.pending = []
      tunnel.pendingBytes = 0
      if (tunnel.upstream.readyState === WebSocket.OPEN || tunnel.upstream.readyState === WebSocket.CONNECTING) {
        try {
          tunnel.upstream.close(GOING_AWAY, "remote tunnel disconnected")
        } catch {
          // Ignore close errors during teardown.
        }
      }
    }
    active.activeWs.clear()

    if (
      action.closeCode !== undefined &&
      (active.socket.readyState === WebSocket.CONNECTING || active.socket.readyState === WebSocket.OPEN)
    ) {
      try {
        active.socket.close(action.closeCode, action.closeReason?.slice(0, 120))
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
      this.openConnection()
    }, delay)
  }

  private armIdlePing(active: ActiveConnection): void {
    if (active.tornDown || !active.welcomed) return
    if (active.idlePingTimer !== null) clearTimeout(active.idlePingTimer)
    active.idlePingTimer = setTimeout(() => {
      active.idlePingTimer = null
      if (active.tornDown || !active.welcomed || active.pendingPingId !== null) return
      const pingId = crypto.randomUUID()
      active.pendingPingId = pingId
      this.enqueue(active, { type: "remote.ping", id: pingId, sentAt: this.now() })
      const pongDeadline = this.options.pongTimeoutMs ?? Math.min(active.heartbeatIntervalMs, DEFAULT_HANDSHAKE_TIMEOUT_MS)
      active.pongTimer = setTimeout(() => {
        active.pongTimer = null
        if (active.tornDown || active.pendingPingId !== pingId) return
        this.failConnection(active, GOING_AWAY, "remote heartbeat timed out", "relay_disconnected")
      }, pongDeadline)
    }, active.heartbeatIntervalMs)
  }

  private handleInbound(active: ActiveConnection, raw: string | Uint8Array | ArrayBuffer): void {
    if (rawByteLength(raw) > active.effectiveMaxFrameBytes) {
      this.failConnection(active, POLICY_VIOLATION, "inbound remote frame exceeds maxFrameBytes", "relay_protocol_error")
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawToText(raw))
    } catch {
      this.failConnection(active, POLICY_VIOLATION, "inbound remote frame is not valid JSON", "relay_protocol_error")
      return
    }

    const decoded = decodeRemoteFrame(parsed)
    if (Result.isFailure(decoded)) {
      this.failConnection(active, POLICY_VIOLATION, "malformed remote frame", "relay_protocol_error")
      return
    }

    const frame = decoded.success
    if (!active.welcomed) {
      this.handleHandshakeFrame(active, frame)
      return
    }

    this.armIdlePing(active)

    switch (frame.type) {
      case "remote.ping":
        this.enqueue(active, { type: "remote.pong", id: frame.id, sentAt: frame.sentAt })
        return
      case "remote.pong":
        if (active.pendingPingId !== null && frame.id === active.pendingPingId) {
          active.pendingPingId = null
          if (active.pongTimer !== null) {
            clearTimeout(active.pongTimer)
            active.pongTimer = null
          }
        }
        return
      case "remote.rpc":
        this.handleRpc(active, frame.payload)
        return
      case "remote.http.request":
        this.handleHttpRequest(active, frame.requestId, frame.path)
        return
      case "remote.http.cancel":
        this.cancelHttp(active, frame.requestId)
        return
      case "remote.ws.open":
        this.handleWsOpen(active, frame.id, frame.path)
        return
      case "remote.ws.data":
        this.handleWsData(active, frame.id, frame.data, frame.binary)
        return
      case "remote.ws.close":
        this.handleWsClose(active, frame.id, frame.code, frame.reason)
        return
      case "remote.rejected":
        this.handlePermanentRejection(active, frame.code, rejectionErrorClass(frame.code))
        return
      case "remote.hello":
      case "remote.welcome":
      case "remote.http.response":
      case "remote.http.chunk":
      case "remote.ws.opened":
        this.failConnection(active, POLICY_VIOLATION, `unexpected remote frame ${frame.type}`, "relay_protocol_error")
        return
    }
  }

  private handleHandshakeFrame(active: ActiveConnection, frame: RemoteFrame): void {
    if (active.handshakeTimer !== null) {
      clearTimeout(active.handshakeTimer)
      active.handshakeTimer = null
    }
    if (frame.type === "remote.rejected") {
      this.handlePermanentRejection(active, frame.code, rejectionErrorClass(frame.code))
      return
    }
    if (frame.type !== "remote.welcome") {
      this.failConnection(active, POLICY_VIOLATION, "expected remote.welcome", "relay_protocol_error")
      return
    }
    if (frame.maxFrameBytes < REMOTE_MIN_MAX_FRAME_BYTES) {
      this.failConnection(
        active,
        POLICY_VIOLATION,
        `remote.welcome maxFrameBytes below minimum ${REMOTE_MIN_MAX_FRAME_BYTES}`,
        "relay_protocol_error",
      )
      return
    }
    const connectionName = this.options.connectionName ?? "default"
    const principal: Sender = {
      kind: "remote",
      remoteId: frame.harnessRecordId,
      connectionName,
      label: connectionName,
    }
    const connection: Connection = {
      id: `remote:${connectionName}:${active.id}`,
      principal,
      authenticating: false,
      deadline: null,
    }
    active.welcomed = true
    active.harnessRecordId = frame.harnessRecordId
    active.principal = principal
    active.connection = connection
    active.effectiveMaxFrameBytes = Math.min(this.options.maxFrameBytes, frame.maxFrameBytes)
    active.httpChunkBytes = computeRemoteHttpChunkBytes(active.effectiveMaxFrameBytes)
    active.wsChunkBytes = computeRemoteWsChunkBytes(active.effectiveMaxFrameBytes)
    active.heartbeatIntervalMs = frame.heartbeatIntervalMs
    this.reconnectAttempts = 0
    this.status = "connected"
    this.recordConnectOutcome(active, "connected")
    this.armIdlePing(active)
  }

  private handleRpc(active: ActiveConnection, payload: unknown): void {
    if (active.connection === null || active.principal === null) return
    const request = decodeProtocolRequest(payload)
    if (Result.isFailure(request)) {
      const id = (payload as { id?: unknown } | null | undefined)?.id
      const replyId = typeof id === "string" || Number.isInteger(id) ? (id as RequestId) : null
      this.enqueueRpc(active, {
        jsonrpc: "2.0",
        id: replyId,
        error: { code: ErrorCode.invalidRequest, message: "the message is not a JSON-RPC 2.0 request" },
      })
      return
    }
    const connection = active.connection
    const principal = active.principal
    void traceProtocolRequest(request.success, () =>
      dispatchAuthenticatedRequest(request.success, {
        db: this.options.db,
        connection,
        principal,
        handlers: this.options.handlers,
        send: (message) => this.enqueueRpc(active, message),
        isOpen: () => !active.tornDown,
        ...(this.options.onInternalError === undefined ? {} : { onInternalError: this.options.onInternalError }),
      }),
    )
  }

  private enqueueRpc(active: ActiveConnection, payload: unknown): void {
    if (active.tornDown) return
    this.enqueue(active, { type: "remote.rpc", payload })
  }

  private handleHttpRequest(active: ActiveConnection, requestId: string, path: string): void {
    if (active.activeHttp.has(requestId)) {
      this.failConnection(active, POLICY_VIOLATION, "duplicate remote http requestId", "relay_protocol_error")
      return
    }
    const route = httpRouteOf(path)
    if (active.activeHttp.size >= this.maxConcurrentHttp) {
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
        JSON.stringify({ code: "service_unavailable", message: "too many concurrent remote HTTP requests" }),
      )
      this.enqueue(
        active,
        {
          type: "remote.http.response",
          requestId,
          status: 503,
          headers: { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" },
        },
        requestId,
      )
      this.enqueue(
        active,
        {
          type: "remote.http.chunk",
          requestId,
          seq: 0,
          dataBase64: Buffer.from(body).toString("base64"),
          eof: true,
        },
        requestId,
      )
      return
    }

    const transfer: ActiveHttpTransfer = { requestId, canceled: false, abort: new AbortController() }
    active.activeHttp.set(requestId, transfer)
    void this.streamHttpTransfer(active, transfer, path, route)
  }

  private async streamHttpTransfer(
    active: ActiveConnection,
    transfer: ActiveHttpTransfer,
    path: string,
    route: "identity" | "content" | "upload" | "browser" | "other",
  ): Promise<void> {
    const span = startSpan("ashe_agent.relay.http", { "ashe_agent.relay.http.route": route })
    let outcome: "ok" | "not_found" | "conflict" | "overloaded" | "canceled" | "failed" = "failed"
    let errorClass: ErrorClass | undefined
    try {
      const principal = active.principal
      if (principal === null) {
        outcome = "canceled"
        return
      }
      const liveTarget = parseBrowserLivePath(path)
      if (liveTarget !== null) {
        const upstream =
          this.options.browserLiveStream === undefined
            ? new Response(JSON.stringify({ code: "not_found", message: "browser live view is not configured" }), {
                status: 404,
                headers: { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" },
              })
            : await this.options.browserLiveStream(liveTarget.sessionId, {
                ...(liveTarget.stream === undefined ? {} : { stream: liveTarget.stream }),
                signal: transfer.abort.signal,
              })
        outcome = httpOutcomeOf(upstream.status)
        if (active.tornDown || transfer.canceled) {
          outcome = "canceled"
          transfer.abort.abort()
          await upstream.body?.cancel().catch(() => {})
          return
        }
        const headers: Record<string, string> = {}
        upstream.headers.forEach((value, key) => {
          if (key.toLowerCase() === "cache-control") return
          headers[key] = value
        })
        headers["Cache-Control"] = "no-store"
        this.enqueue(
          active,
          {
            type: "remote.http.response",
            requestId: transfer.requestId,
            status: upstream.status,
            headers,
          },
          transfer.requestId,
        )
        if (upstream.body === null) {
          this.enqueue(
            active,
            {
              type: "remote.http.chunk",
              requestId: transfer.requestId,
              seq: 0,
              dataBase64: "",
              eof: true,
            },
            transfer.requestId,
          )
          return
        }
        const reader = upstream.body.getReader()
        let seq = 0
        try {
          while (true) {
            if (active.tornDown || transfer.canceled) {
              outcome = "canceled"
              transfer.abort.abort()
              await reader.cancel().catch(() => {})
              return
            }
            const { done, value } = await reader.read()
            if (active.tornDown || transfer.canceled) {
              outcome = "canceled"
              transfer.abort.abort()
              await reader.cancel().catch(() => {})
              return
            }
            if (done) {
              this.enqueue(
                active,
                {
                  type: "remote.http.chunk",
                  requestId: transfer.requestId,
                  seq,
                  dataBase64: "",
                  eof: true,
                },
                transfer.requestId,
              )
              return
            }
            let offset = 0
            while (offset < value.byteLength) {
              if (active.tornDown || transfer.canceled) {
                outcome = "canceled"
                transfer.abort.abort()
                await reader.cancel().catch(() => {})
                return
              }
              const end = Math.min(offset + active.httpChunkBytes, value.byteLength)
              const slice = value.subarray(offset, end)
              this.enqueue(
                active,
                {
                  type: "remote.http.chunk",
                  requestId: transfer.requestId,
                  seq,
                  dataBase64: Buffer.from(slice).toString("base64"),
                  eof: false,
                },
                transfer.requestId,
              )
              offset = end
              seq += 1
              await this.yieldChunk()
            }
          }
        } catch (readFailure) {
          if (active.tornDown || transfer.canceled) {
            outcome = "canceled"
            transfer.abort.abort()
            await reader.cancel().catch(() => {})
            return
          }
          throw readFailure
        } finally {
          reader.releaseLock()
        }
      }
      const result = dispatchAuthorizedGet(
        path,
        {
          principal,
          credentialExpiresAt: null,
        },
        {
          db: this.options.db,
          retainedOriginal: this.options.retainedOriginal,
          stagedUploadOriginal: this.options.stagedUploadOriginal,
        },
      )
      outcome = httpOutcomeOf(result.status)
      if (active.tornDown || transfer.canceled) {
        outcome = "canceled"
        return
      }
      this.enqueue(
        active,
        {
          type: "remote.http.response",
          requestId: transfer.requestId,
          status: result.status,
          headers: result.headers,
        },
        transfer.requestId,
      )
      if (result.body.byteLength === 0) {
        if (active.tornDown || transfer.canceled) {
          outcome = "canceled"
          return
        }
        this.enqueue(
          active,
          {
            type: "remote.http.chunk",
            requestId: transfer.requestId,
            seq: 0,
            dataBase64: "",
            eof: true,
          },
          transfer.requestId,
        )
        return
      }
      let offset = 0
      let seq = 0
      while (offset < result.body.byteLength) {
        if (active.tornDown || transfer.canceled) {
          outcome = "canceled"
          return
        }
        const end = Math.min(offset + active.httpChunkBytes, result.body.byteLength)
        const slice = result.body.subarray(offset, end)
        const eof = end >= result.body.byteLength
        this.enqueue(
          active,
          {
            type: "remote.http.chunk",
            requestId: transfer.requestId,
            seq,
            dataBase64: Buffer.from(slice).toString("base64"),
            eof,
          },
          transfer.requestId,
        )
        offset = end
        seq += 1
        if (!eof) {
          await this.yieldChunk()
        }
      }
    } catch (failure) {
      if (active.tornDown || transfer.canceled) {
        outcome = "canceled"
        return
      }
      outcome = "failed"
      errorClass = "internal"
      this.options.onInternalError?.("remote.http.request", failure)
      const body = new TextEncoder().encode(JSON.stringify({ code: "internal_error", message: "internal error" }))
      this.enqueue(
        active,
        {
          type: "remote.http.response",
          requestId: transfer.requestId,
          status: 500,
          headers: { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" },
        },
        transfer.requestId,
      )
      this.enqueue(
        active,
        {
          type: "remote.http.chunk",
          requestId: transfer.requestId,
          seq: 0,
          dataBase64: Buffer.from(body).toString("base64"),
          eof: true,
        },
        transfer.requestId,
      )
    } finally {
      if (active.activeHttp.get(transfer.requestId) === transfer) {
        active.activeHttp.delete(transfer.requestId)
      }
      endSpan(span, { "ashe_agent.relay.http.outcome": outcome }, errorClass)
      countOne("ashe_agent.relay.http.requests", {
        "ashe_agent.relay.http.route": route,
        "ashe_agent.relay.http.outcome": outcome,
      })
    }
  }

  private cancelHttp(active: ActiveConnection, requestId: string): void {
    const transfer = active.activeHttp.get(requestId)
    if (transfer === undefined) return
    transfer.canceled = true
    transfer.abort.abort()
    active.activeHttp.delete(requestId)
    this.pruneQueuedFrames(active, (entry) => entry.requestId === requestId)
  }

  private handleWsOpen(active: ActiveConnection, id: string, path: string): void {
    if (active.activeWs.has(id)) {
      this.failConnection(active, POLICY_VIOLATION, "duplicate remote ws id", "relay_protocol_error")
      return
    }
    const target = parseBrowserVncPath(path)
    if (target === null) {
      this.enqueue(active, { type: "remote.ws.close", id, code: POLICY_VIOLATION, reason: "invalid ws tunnel path" })
      return
    }
    if (active.activeWs.size >= this.maxConcurrentWs) {
      this.enqueue(active, { type: "remote.ws.close", id, code: 1013, reason: "too many concurrent ws tunnels" })
      return
    }
    if (this.options.browserVncSocket === undefined) {
      this.enqueue(active, { type: "remote.ws.close", id, code: POLICY_VIOLATION, reason: "browser vnc is not configured" })
      return
    }
    const upstreamResult = this.options.browserVncSocket(target.sessionId)
    if (!upstreamResult.ok) {
      this.enqueue(active, {
        type: "remote.ws.close",
        id,
        code: upstreamResult.status === 404 ? POLICY_VIOLATION : 1011,
        reason: upstreamResult.message.slice(0, 120),
      })
      return
    }

    const upstream = upstreamResult.socket
    upstream.binaryType = "arraybuffer"
    const tunnel: ActiveWsTunnel = {
      id,
      upstream,
      pending: [],
      pendingBytes: 0,
      closed: false,
    }
    active.activeWs.set(id, tunnel)

    const closeTunnelRemote = (code?: number, reason?: string) => {
      if (tunnel.closed) return
      tunnel.closed = true
      tunnel.pending = []
      tunnel.pendingBytes = 0
      if (active.activeWs.get(id) === tunnel) active.activeWs.delete(id)
      this.enqueue(active, {
        type: "remote.ws.close",
        id,
        ...(code === undefined ? {} : { code: safeTunnelCloseCode(code) }),
        ...(reason === undefined || reason.length === 0 ? {} : { reason: reason.slice(0, 120) }),
      })
    }

    upstream.addEventListener("open", () => {
      if (active.tornDown || tunnel.closed) return
      this.enqueue(active, { type: "remote.ws.opened", id })
      for (const chunk of tunnel.pending) {
        if (upstream.readyState !== WebSocket.OPEN) break
        upstream.send(chunk)
      }
      tunnel.pending = []
      tunnel.pendingBytes = 0
    })

    upstream.addEventListener("message", (event) => {
      if (active.tornDown || tunnel.closed) return
      const payload = event.data
      if (typeof payload === "string") {
        const raw = Buffer.from(payload, "utf8")
        this.sendWsDataChunks(active, id, raw, false)
      } else if (payload instanceof ArrayBuffer) {
        this.sendWsDataChunks(active, id, Buffer.from(payload), true)
      } else if (payload instanceof Uint8Array) {
        this.sendWsDataChunks(active, id, Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength), true)
      }
    })

    upstream.addEventListener("close", (event) => {
      closeTunnelRemote(event.code, event.reason)
    })

    upstream.addEventListener("error", () => {
      closeTunnelRemote(1011, "upstream vnc error")
    })
  }

  private sendWsDataChunks(active: ActiveConnection, id: string, bytes: Buffer, binary: boolean): void {
    if (bytes.byteLength === 0) {
      this.enqueue(active, { type: "remote.ws.data", id, data: "", binary }, id)
      return
    }
    let offset = 0
    while (offset < bytes.byteLength) {
      const end = Math.min(offset + active.wsChunkBytes, bytes.byteLength)
      const slice = bytes.subarray(offset, end)
      this.enqueue(
        active,
        {
          type: "remote.ws.data",
          id,
          data: slice.toString("base64"),
          binary,
        },
        id,
      )
      offset = end
    }
  }

  private handleWsData(active: ActiveConnection, id: string, data: string, binary: boolean): void {
    const tunnel = active.activeWs.get(id)
    if (tunnel === undefined || tunnel.closed) return
    const decoded = Buffer.from(data, "base64")
    const payload: string | Uint8Array = binary ? new Uint8Array(decoded) : decoded.toString("utf8")
    if (tunnel.upstream.readyState === WebSocket.OPEN) {
      tunnel.upstream.send(payload)
    } else if (tunnel.upstream.readyState === WebSocket.CONNECTING) {
      const size = decoded.byteLength
      if (tunnel.pendingBytes + size > MAX_WS_PENDING_BYTES) {
        this.handleWsClose(active, id, POLICY_VIOLATION, "pending ws buffer exceeded")
        this.enqueue(active, {
          type: "remote.ws.close",
          id,
          code: POLICY_VIOLATION,
          reason: "pending ws buffer exceeded",
        })
        return
      }
      tunnel.pending.push(payload)
      tunnel.pendingBytes += size
    } else {
      this.handleWsClose(active, id, 1000, "upstream closed")
      this.enqueue(active, { type: "remote.ws.close", id, code: 1000, reason: "upstream closed" })
    }
  }

  private handleWsClose(active: ActiveConnection, id: string, code?: number, reason?: string): void {
    const tunnel = active.activeWs.get(id)
    if (tunnel === undefined) return
    tunnel.closed = true
    tunnel.pending = []
    tunnel.pendingBytes = 0
    active.activeWs.delete(id)
    this.pruneQueuedFrames(active, (entry) => entry.requestId === id)
    if (tunnel.upstream.readyState === WebSocket.OPEN || tunnel.upstream.readyState === WebSocket.CONNECTING) {
      try {
        tunnel.upstream.close(safeTunnelCloseCode(code), reason?.slice(0, 120))
      } catch {
        // Ignore close errors on an already closing socket.
      }
    }
  }

  private pruneQueuedFrames(active: ActiveConnection, predicate: (entry: OutboundEntry) => boolean): void {
    if (active.outboundQueue.length === 0) return
    const kept: Array<OutboundEntry> = []
    for (const entry of active.outboundQueue) {
      if (predicate(entry)) {
        active.queuedBytes -= entry.bytes
      } else {
        kept.push(entry)
      }
    }
    active.outboundQueue = kept
  }

  private enqueue(active: ActiveConnection, frame: RemoteFrame, requestId?: string): void {
    if (active.tornDown) return
    const raw = JSON.stringify(frame)
    const bytes = Buffer.byteLength(raw, "utf8")

    if (bytes > active.effectiveMaxFrameBytes) {
      this.failConnection(
        active,
        POLICY_VIOLATION,
        "outbound frame exceeds effective maxFrameBytes",
        "relay_protocol_error",
      )
      return
    }

    if (active.queuedBytes + active.socket.bufferedAmount + bytes > this.maxTunnelOutboundBytes) {
      this.failConnection(active, POLICY_VIOLATION, "remote outbound queue exceeded", "relay_disconnected")
      return
    }

    active.outboundQueue.push({
      raw,
      bytes,
      ...(requestId === undefined ? {} : { requestId }),
    })
    active.queuedBytes += bytes
    this.scheduleDrain(active)
  }

  private scheduleDrain(active: ActiveConnection): void {
    if (active.tornDown || active.drainScheduled) return
    active.drainScheduled = true
    queueMicrotask(() => {
      active.drainScheduled = false
      this.drain(active)
    })
  }

  private drain(active: ActiveConnection): void {
    if (active.tornDown || active.socket.readyState !== WebSocket.OPEN) return
    while (active.outboundQueue.length > 0) {
      if (active.socket.bufferedAmount > this.maxTunnelOutboundBytes) {
        this.failConnection(active, POLICY_VIOLATION, "remote outbound queue exceeded", "relay_disconnected")
        return
      }
      if (active.socket.bufferedAmount > 0 && active.socket.bufferedAmount >= this.drainHighWaterBytes) {
        if (active.drainRetryTimer === null) {
          active.drainRetryTimer = setTimeout(() => {
            active.drainRetryTimer = null
            this.drain(active)
          }, DRAIN_RETRY_MS)
        }
        return
      }
      const entry = active.outboundQueue.shift()!
      active.queuedBytes = Math.max(0, active.queuedBytes - entry.bytes)
      try {
        active.socket.send(entry.raw)
      } catch {
        this.failConnection(active, GOING_AWAY, "remote socket write failed", "relay_disconnected")
        return
      }
    }
  }
}

export const startRemoteClient = (options: RemoteClientOptions): RemoteClient => {
  const client = new RemoteClient(options)
  client.start()
  return client
}
