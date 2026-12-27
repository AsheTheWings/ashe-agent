import type { Database } from "bun:sqlite"
import type { Server, ServerWebSocket } from "bun"
import { context as otelContext } from "@opentelemetry/api"
import { Result, Schema } from "effect"
import {
  AnyRequest,
  BROWSER_LIVE_PATH_PREFIX,
  ErrorCode,
  OWNER_IDENTITY_PATH,
  PROTOCOL_PATH,
  PROTOCOL_VERSIONS,
  RETAINED_CONTENT_PATH,
  STAGED_UPLOAD_CONTENT_PATH,
  authMethods,
  methods,
  unsupportedVersionError,
  type ErrorObject,
  type HarnessCapabilities,
  type MethodName,
  type ParamsOf,
  type RequestId,
  type ResultOf,
  type Sender,
} from "@ashe-agent/protocol"
import { authenticate, principalActive, type AuthenticateResult } from "../auth/credentials.ts"
import { emitLog, endSpan, startSpan, withSpan, type ErrorClass } from "../telemetry/signals.ts"
import { harnessIdentity } from "../store/identity.ts"
import type { BrowserVncSocketResult } from "../tools/browser/index.ts"

/** How long a connection may wait before its first message, which must authenticate it. */
export const AUTH_DEADLINE_MS = 10_000

/** How often the server checks whether a connection's API token was revoked. */
export const REVOCATION_CHECK_MS = 1_000

/** The WebSocket close code for a connection refused by authentication or policy. */
export const POLICY_VIOLATION = 1008

/** Feature capabilities advertised by this harness in Protocol v3 and remote handshakes. */
export const HARNESS_CAPABILITIES: HarnessCapabilities = {
  clientPrimitives: true,
  agentDbs: true,
  sharedMemory: true,
  stagePath: true,
  fsComplete: true,
}

/** The error class of a protocol error code. */
export const protocolErrorClassOf = (code: number): ErrorClass => {
  switch (code) {
    case ErrorCode.invalidRequest:
      return "invalid_request"
    case ErrorCode.methodNotFound:
      return "method_not_found"
    case ErrorCode.invalidParams:
      return "invalid_params"
    case ErrorCode.unsupportedVersion:
      return "unsupported_version"
    case ErrorCode.unauthenticated:
      return "unauthenticated"
    case ErrorCode.authenticationFailed:
      return "authentication_failed"
    case ErrorCode.notFound:
      return "not_found"
    case ErrorCode.conflict:
      return "conflict"
    case ErrorCode.alreadyResolved:
      return "already_resolved"
    case ErrorCode.invalidInput:
      return "invalid_input"
    default:
      return "internal"
  }
}

export interface Connection {
  readonly id: string
  principal: Sender | null
  /** Set while the first message is authenticating; any other message then closes the connection. */
  authenticating: boolean
  deadline: ReturnType<typeof setTimeout> | null
}

/** What a method handler gets: the connection's principal and ways to send it notifications. */
export interface RequestContext {
  readonly principal: Sender
  readonly connection: Connection
  readonly notify: (message: unknown) => void
  /** Runs `action` right after the request's response is sent. */
  readonly afterResponse: (action: () => void) => void
}

/** A method's handler; it throws a `ProtocolError` to answer with an error. */
export type Handler<M extends MethodName> = (params: ParamsOf<M>, context: RequestContext) => Promise<ResultOf<M>>

export type Handlers = { readonly [M in Exclude<MethodName, (typeof authMethods)[number]>]?: Handler<M> }

export class ProtocolError extends Error {
  constructor(readonly error: ErrorObject) {
    super(error.message)
  }
}

export interface WebSocketServerOptions {
  readonly db: Database
  readonly hostname: string
  readonly port: number
  readonly serverRevision?: string
  readonly handlers: Handlers
  /** Reads one authenticated retained original for the content download endpoint. */
  readonly retainedOriginal?: (
    sessionId: string,
    contentId: string,
    referenceId: string,
  ) => RetainedOriginalResult
  /** Reads one owner-scoped finalized upload original for composer previews. */
  readonly stagedUploadOriginal?: (principal: Sender, uploadId: string) => RetainedOriginalResult
  /** Proxies a session's read-only browserctl live-view stream (`GET /v1/browser/:sessionId/live`). */
  readonly browserLiveStream?: (
    sessionId: string,
    options: { readonly stream?: "focused" | "grid"; readonly signal: AbortSignal },
  ) => Promise<Response>
  /** Opens a bidirectional upstream VNC WebSocket for a session (`WS /v1/browser/:sessionId/vnc`). */
  readonly browserVncSocket?: (sessionId: string) => BrowserVncSocketResult
  readonly now?: () => number
  readonly onClose?: (connection: Connection) => void
  /** Receives a handler's unexpected failure, which the client sees only as an internal error. */
  readonly onInternalError?: (method: string, failure: unknown) => void
}

export type RetainedOriginalResult =
  | {
      readonly status: "ok"
      readonly bytes: Uint8Array
      readonly mediaType: string
      readonly filename: string
    }
  | { readonly status: "missing"; readonly message: string }
  | { readonly status: "unavailable"; readonly message: string }

export interface WebSocketServer {
  /** The URL clients connect to. */
  readonly url: string
  readonly stop: () => Promise<void>
}

const formatHost = (hostname: string) => (hostname.includes(":") ? `[${hostname}]` : hostname)

/** The URL clients connect to on a server listening at the given host and port. */
export const protocolUrl = (hostname: string, port: number) => `ws://${formatHost(hostname)}:${port}${PROTOCOL_PATH}`

const error = (code: number, message: string): ErrorObject => ({ code, message })

const decodeRequest = Schema.decodeUnknownResult(AnyRequest, { onExcessProperty: "error" })

/** Decodes one inbound JSON-RPC 2.0 request frame rejecting excess properties. */
export const decodeProtocolRequest = decodeRequest

/** Runs one decoded protocol request inside an `ashe_agent.request` span. */
export const traceProtocolRequest = async (
  request: AnyRequest,
  handle: () => Promise<ErrorObject | null>,
): Promise<ErrorObject | null> => {
  const method = Object.hasOwn(methods, request.method) ? request.method : "unknown"
  const span = startSpan("ashe_agent.request", { "rpc.method": method })
  let failed: ErrorObject | null = null
  try {
    failed = await otelContext.with(withSpan(span), handle)
    return failed
  } finally {
    endSpan(span, {}, failed === null ? undefined : protocolErrorClassOf(failed.code))
  }
}

/** Dispatches one decoded JSON-RPC 2.0 request for an already-authenticated connection. */
export const dispatchAuthenticatedRequest = async (
  request: AnyRequest,
  context: {
    readonly db: Database
    readonly connection: Connection
    readonly principal: Sender
    readonly handlers: Handlers
    readonly send: (message: unknown) => void
    readonly refuse?: (id: RequestId | null, failure: ErrorObject) => void
    readonly isOpen?: () => boolean
    readonly onInternalError?: (method: string, failure: unknown) => void
  },
): Promise<ErrorObject | null> => {
  const isOpen = context.isOpen ?? (() => true)
  const send = (message: unknown) => {
    if (isOpen()) context.send(message)
  }
  const respond = (id: RequestId | null, result: unknown) => send({ jsonrpc: "2.0", id, result })
  const failWith = (failure: ErrorObject) => {
    send({ jsonrpc: "2.0", id: request.id, error: failure })
    return failure
  }
  if (!principalActive(context.db, context.principal)) {
    const failure = error(ErrorCode.unauthenticated, "the API token was revoked")
    if (context.refuse !== undefined) context.refuse(request.id, failure)
    else failWith(failure)
    return failure
  }
  if ((authMethods as ReadonlyArray<string>).includes(request.method)) {
    return failWith(error(ErrorCode.invalidRequest, "the connection is already authenticated"))
  }
  const name = request.method as Exclude<MethodName, (typeof authMethods)[number]>
  const handler = Object.hasOwn(methods, name) ? (context.handlers[name] as Handler<typeof name> | undefined) : undefined
  if (handler === undefined) return failWith(error(ErrorCode.methodNotFound, `unknown method ${request.method}`))
  const params = Schema.decodeUnknownResult(methods[name].params as Schema.Codec<any, unknown>)(request.params ?? {}, {
    onExcessProperty: "error",
  })
  if (Result.isFailure(params)) return failWith(error(ErrorCode.invalidParams, params.failure.message))
  try {
    const after: Array<() => void> = []
    const result = await handler(params.success, {
      principal: context.principal,
      connection: context.connection,
      notify: send,
      afterResponse: (action) => after.push(action),
    })
    if (!isOpen()) return null
    respond(request.id, result)
    for (const action of after) {
      if (!isOpen()) break
      action()
    }
    return null
  } catch (failure) {
    if (failure instanceof ProtocolError) return failWith(failure.error)
    emitLog("ashe_agent.request.internal_error", { "rpc.method": request.method, "error.type": "internal" })
    context.onInternalError?.(request.method, failure)
    return failWith(error(ErrorCode.internalError, "internal error"))
  }
}

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
  Pragma: "no-cache",
  Vary: "Authorization",
} as const

const isBrowserLivePathname = (pathname: string): boolean => {
  if (!pathname.startsWith(`${BROWSER_LIVE_PATH_PREFIX}/`)) return false
  const parts = pathname.slice(BROWSER_LIVE_PATH_PREFIX.length + 1).split("/")
  return parts.length === 2 && parts[1] === "live" && parts[0]!.length > 0
}

/** Parses `/v1/browser/:sessionId/vnc` (without query or fragment) into `{ sessionId }`, or null. */
export const parseBrowserVncPath = (rawPath: string): { readonly sessionId: string } | null => {
  const match = /^\/v1\/browser\/([^/?#]+)\/vnc$/u.exec(rawPath)
  if (match === null) return null
  let sessionId: string
  try {
    sessionId = decodeURIComponent(match[1]!)
  } catch {
    return null
  }
  return sessionId.length > 0 ? { sessionId } : null
}

const safeWsCloseCode = (code: number | undefined, fallback = 1000): number => {
  if (code === undefined || !Number.isInteger(code)) return fallback
  if (code === 1000) return 1000
  if (code >= 1001 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) return code
  if (code >= 3000 && code <= 4999) return code
  return fallback
}

const MAX_VNC_PENDING_BYTES = 1024 * 1024

interface VncConnection {
  readonly kind: "vnc"
  readonly principal: Sender
  readonly upstream: WebSocket
  pending: Array<string | Uint8Array>
  pendingBytes: number
  closed: boolean
}

type SocketData = Connection | VncConnection

const isVncConnection = (data: SocketData): data is VncConnection => "kind" in data && data.kind === "vnc"

/** Parses `/v1/browser/:sessionId/live[?stream=focused|grid]` into `{ sessionId, stream }`, or null. */
export const parseBrowserLivePath = (
  rawPath: string,
): { readonly sessionId: string; readonly stream?: "focused" | "grid" } | null => {
  const queryIndex = rawPath.indexOf("?")
  const pathname = queryIndex === -1 ? rawPath : rawPath.slice(0, queryIndex)
  if (!pathname.startsWith(`${BROWSER_LIVE_PATH_PREFIX}/`)) return null
  const parts = pathname.slice(BROWSER_LIVE_PATH_PREFIX.length + 1).split("/")
  if (parts.length !== 2 || parts[1] !== "live" || !parts[0]) return null
  let sessionId: string
  try {
    sessionId = decodeURIComponent(parts[0])
  } catch {
    return null
  }
  if (sessionId.length === 0) return null
  if (queryIndex === -1) return { sessionId }
  const search = rawPath.slice(queryIndex + 1)
  if (search === "stream=focused") return { sessionId, stream: "focused" }
  if (search === "stream=grid") return { sessionId, stream: "grid" }
  return null
}

export interface AuthorizedHttpDispatchResult {
  readonly status: number
  readonly headers: Record<string, string>
  readonly body: Uint8Array
}

/** Dispatches an already-authenticated HTTP GET path against owner identity, retained content, or staged uploads. */
export const dispatchAuthorizedGet = (
  pathname: string,
  auth: { readonly principal: Sender; readonly credentialExpiresAt: number | null },
  deps: {
    readonly db: Database
    readonly retainedOriginal?: WebSocketServerOptions["retainedOriginal"]
    readonly stagedUploadOriginal?: WebSocketServerOptions["stagedUploadOriginal"]
  },
): AuthorizedHttpDispatchResult => {
  const jsonResult = (body: unknown, status: number): AuthorizedHttpDispatchResult => ({
    status,
    headers: { ...NO_STORE_HEADERS, "Content-Type": "application/json; charset=utf-8" },
    body: new TextEncoder().encode(JSON.stringify(body)),
  })
  const serveOriginal = (original: RetainedOriginalResult): AuthorizedHttpDispatchResult => {
    if (original.status === "missing") {
      return jsonResult({ code: "not_found", message: original.message }, 404)
    }
    if (original.status === "unavailable") {
      return jsonResult({ code: "representation_unavailable", message: original.message }, 409)
    }
    const filename = original.filename.replace(/[\r\n"\\]/g, "_").replace(/[^\x20-\x7e]/g, "_")
    const mediaType = original.mediaType.replace(/[^\x20-\x7e]/g, "").trim() || "application/octet-stream"
    return {
      status: 200,
      headers: {
        ...NO_STORE_HEADERS,
        "Content-Type": mediaType,
        "Content-Disposition": `attachment; filename="${filename || "download"}"`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
      body: original.bytes,
    }
  }

  if (pathname.includes("?") || pathname.includes("#")) {
    return jsonResult({ code: "not_found", message: "not found" }, 404)
  }

  if (pathname === OWNER_IDENTITY_PATH) {
    return jsonResult(
      {
        principal: auth.principal,
        credentialExpiresAt: auth.credentialExpiresAt,
        harnessId: harnessIdentity(deps.db),
      },
      200,
    )
  }

  if (pathname.startsWith(`${STAGED_UPLOAD_CONTENT_PATH}/`)) {
    const uploadParts = pathname
      .slice(STAGED_UPLOAD_CONTENT_PATH.length + 1)
      .split("/")
      .map((part) => {
        try {
          return decodeURIComponent(part)
        } catch {
          return ""
        }
      })
    if (uploadParts.length !== 2 || uploadParts[0] === "" || uploadParts[1] !== "content") {
      return jsonResult({ code: "not_found", message: "no staged upload at this address" }, 404)
    }
    if (deps.stagedUploadOriginal === undefined) {
      return jsonResult({ code: "not_found", message: "staged upload content is unavailable" }, 404)
    }
    return serveOriginal(deps.stagedUploadOriginal(auth.principal, uploadParts[0]!))
  }

  if (pathname.startsWith(`${RETAINED_CONTENT_PATH}/`)) {
    const parts = pathname
      .slice(RETAINED_CONTENT_PATH.length + 1)
      .split("/")
      .map((part) => {
        try {
          return decodeURIComponent(part)
        } catch {
          return ""
        }
      })
    if (parts.length !== 3 || parts.some((part) => part === "")) {
      return jsonResult({ code: "not_found", message: "no retained content at this address" }, 404)
    }
    if (deps.retainedOriginal === undefined) {
      return jsonResult({ code: "not_found", message: "retained content is unavailable" }, 404)
    }
    return serveOriginal(deps.retainedOriginal(parts[0]!, parts[1]!, parts[2]!))
  }

  return jsonResult({ code: "not_found", message: "not found" }, 404)
}

/**
 * Serves the protocol on `/v1/ws` and authenticated HTTP GET endpoints for
 * owner identity, retained content, and staged uploads. Requests carrying an
 * `Origin` header are refused with 403. A WebSocket connection's first message
 * must authenticate it with an API token within `AUTH_DEADLINE_MS`.
 */
export const startWebSocketServer = (options: WebSocketServerOptions): WebSocketServer => {
  const now = options.now ?? Date.now
  const serverRevision = options.serverRevision ?? "unknown"
  const sockets = new Set<ServerWebSocket<Connection>>()
  const vncSockets = new Set<ServerWebSocket<VncConnection>>()

  const authorized = (request: Request): AuthenticateResult => {
    const authorization = request.headers.get("authorization")
    if (authorization === null || !authorization.startsWith("Bearer ")) return { ok: false }
    const outcome = authenticate(options.db, authorization.slice("Bearer ".length), now())
    return outcome.ok && principalActive(options.db, outcome.principal) ? outcome : { ok: false }
  }
  const withNoStore = (headers: Readonly<Record<string, string>> = {}) => ({ ...NO_STORE_HEADERS, ...headers })
  const json = (body: unknown, status: number, headers: Readonly<Record<string, string>> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: withNoStore({ "Content-Type": "application/json; charset=utf-8", ...headers }),
    })

  const send = (socket: ServerWebSocket<Connection>, message: unknown) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
  }
  const respond = (socket: ServerWebSocket<Connection>, id: RequestId | null, result: unknown) =>
    send(socket, { jsonrpc: "2.0", id, result })
  const fail = (socket: ServerWebSocket<Connection>, id: RequestId | null, failure: ErrorObject) =>
    send(socket, { jsonrpc: "2.0", id, error: failure })
  const refuse = (socket: ServerWebSocket<Connection>, id: RequestId | null, failure: ErrorObject) => {
    fail(socket, id, failure)
    socket.close(POLICY_VIOLATION, failure.message.slice(0, 120))
  }

  /** Authenticates the connection by its first request, returning the error it answered with, if any. */
  const authenticateConnection = async (socket: ServerWebSocket<Connection>, request: AnyRequest): Promise<ErrorObject | null> => {
    const refusing = (failure: ErrorObject) => {
      refuse(socket, request.id, failure)
      return failure
    }
    if (socket.data.authenticating) {
      return refusing(error(ErrorCode.unauthenticated, "wait for authentication before sending more"))
    }
    socket.data.authenticating = true
    const method = request.method as (typeof authMethods)[number]
    if (!(authMethods as ReadonlyArray<string>).includes(method)) {
      return refusing(error(ErrorCode.unauthenticated, "the first message must authenticate"))
    }
    const params = Schema.decodeUnknownResult(methods[method].params as Schema.Codec<any, unknown>)(request.params, {
      onExcessProperty: "error",
    })
    if (Result.isFailure(params)) {
      return refusing(error(ErrorCode.invalidParams, `invalid params for ${method}`))
    }
    const value = params.success as ParamsOf<"auth.authenticate">
    if (!(PROTOCOL_VERSIONS as ReadonlyArray<number>).includes(value.protocolVersion)) {
      return refusing(unsupportedVersionError())
    }
    const outcome = authenticate(options.db, value.token, now())
    if (!outcome.ok) return refusing(error(ErrorCode.authenticationFailed, "invalid token"))
    const result: ResultOf<"auth.authenticate"> = {
      principal: outcome.principal,
      protocolVersion: value.protocolVersion,
      supportedVersions: [...PROTOCOL_VERSIONS],
      harnessId: harnessIdentity(options.db),
      serverRevision,
      capabilities: HARNESS_CAPABILITIES,
    }
    if (socket.readyState !== WebSocket.OPEN) return null
    if (socket.data.deadline !== null) clearTimeout(socket.data.deadline)
    socket.data.deadline = null
    socket.data.principal = result.principal
    respond(socket, request.id, result)
    return null
  }

  /** Handles one decoded request, traced as one `ashe_agent.request` span. */
  const traced = async (request: AnyRequest, handle: () => Promise<ErrorObject | null>) => {
    await traceProtocolRequest(request, handle)
  }

  /** Handles one request after authentication, returning the error it answered with, if any. */
  const handle = (socket: ServerWebSocket<Connection>, request: AnyRequest, principal: Sender) =>
    dispatchAuthenticatedRequest(request, {
      db: options.db,
      connection: socket.data,
      principal,
      handlers: options.handlers,
      send: (message) => send(socket, message),
      refuse: (id, failure) => refuse(socket, id, failure),
      isOpen: () => socket.readyState === WebSocket.OPEN,
      ...(options.onInternalError === undefined ? {} : { onInternalError: options.onInternalError }),
    })

  const server: Server<SocketData> = Bun.serve<SocketData>({
    hostname: options.hostname,
    port: options.port,
    async fetch(request, server) {
      if (request.headers.get("origin") !== null) {
        return new Response("origin not allowed", { status: 403, headers: withNoStore() })
      }
      const url = new URL(request.url)
      if (url.pathname.startsWith(`${BROWSER_LIVE_PATH_PREFIX}/`) && url.pathname.endsWith("/vnc")) {
        const vncTarget = parseBrowserVncPath(`${url.pathname}${url.search}${url.hash}`)
        if (vncTarget === null) {
          return json({ code: "invalid_request", message: "invalid browser vnc path" }, 400)
        }
        const auth = authorized(request)
        if (!auth.ok) {
          return json(
            { code: "unauthenticated", message: "a valid bearer credential is required" },
            401,
            { "WWW-Authenticate": "Bearer" },
          )
        }
        if (options.browserVncSocket === undefined) {
          return json({ code: "not_found", message: "browser vnc is not configured" }, 404)
        }
        const upstreamResult = options.browserVncSocket(vncTarget.sessionId)
        if (!upstreamResult.ok) {
          return json({ code: upstreamResult.code, message: upstreamResult.message }, upstreamResult.status)
        }
        const vncData: VncConnection = {
          kind: "vnc",
          principal: auth.principal,
          upstream: upstreamResult.socket,
          pending: [],
          pendingBytes: 0,
          closed: false,
        }
        if (server.upgrade(request, { data: vncData })) return undefined
        try {
          upstreamResult.socket.close(1000, "upgrade failed")
        } catch {}
        return new Response("a WebSocket upgrade is required", { status: 426 })
      }
      if (isBrowserLivePathname(url.pathname)) {
        const liveTarget = parseBrowserLivePath(`${url.pathname}${url.search}`)
        if (liveTarget === null) {
          return json({ code: "invalid_request", message: "invalid browser live view query" }, 400)
        }
        if (request.method !== "GET") {
          return json({ code: "method_not_allowed", message: "only GET is supported" }, 405, { Allow: "GET" })
        }
        const auth = authorized(request)
        if (!auth.ok) {
          return json(
            { code: "unauthenticated", message: "a valid bearer credential is required" },
            401,
            { "WWW-Authenticate": "Bearer" },
          )
        }
        if (options.browserLiveStream === undefined) {
          return json({ code: "not_found", message: "browser live view is not configured" }, 404)
        }
        const upstream = await options.browserLiveStream(liveTarget.sessionId, {
          ...(liveTarget.stream === undefined ? {} : { stream: liveTarget.stream }),
          signal: request.signal,
        })
        const headers = new Headers(upstream.headers)
        headers.set("Cache-Control", "no-store")
        return new Response(upstream.body, { status: upstream.status, headers })
      }
      if (
        url.pathname === OWNER_IDENTITY_PATH ||
        url.pathname.startsWith(`${RETAINED_CONTENT_PATH}/`) ||
        url.pathname.startsWith(`${STAGED_UPLOAD_CONTENT_PATH}/`)
      ) {
        if (request.method !== "GET") {
          return json({ code: "method_not_allowed", message: "only GET is supported" }, 405, { Allow: "GET" })
        }
        const auth = authorized(request)
        if (!auth.ok) {
          return json(
            { code: "unauthenticated", message: "a valid bearer credential is required" },
            401,
            { "WWW-Authenticate": "Bearer" },
          )
        }
        const dispatched = dispatchAuthorizedGet(url.pathname, auth, {
          db: options.db,
          retainedOriginal: options.retainedOriginal,
          stagedUploadOriginal: options.stagedUploadOriginal,
        })
        return new Response(dispatched.body, { status: dispatched.status, headers: dispatched.headers })
      }
      if (url.pathname !== PROTOCOL_PATH) return new Response("not found", { status: 404 })
      const connection: Connection = { id: crypto.randomUUID(), principal: null, authenticating: false, deadline: null }
      if (server.upgrade(request, { data: connection })) return undefined
      return new Response("a WebSocket upgrade is required", { status: 426 })
    },
    websocket: {
      open(socket) {
        if (isVncConnection(socket.data)) {
          const vncSocket = socket as ServerWebSocket<VncConnection>
          const data = vncSocket.data
          vncSockets.add(vncSocket)
          data.upstream.binaryType = "arraybuffer"
          data.upstream.addEventListener("open", () => {
            if (data.closed) return
            for (const chunk of data.pending) {
              if (data.upstream.readyState !== WebSocket.OPEN) break
              data.upstream.send(chunk)
            }
            data.pending = []
            data.pendingBytes = 0
          })
          data.upstream.addEventListener("message", (event) => {
            if (data.closed || vncSocket.readyState !== WebSocket.OPEN) return
            const payload = event.data
            if (typeof payload === "string") {
              vncSocket.send(payload)
            } else if (payload instanceof ArrayBuffer) {
              vncSocket.send(new Uint8Array(payload))
            } else if (payload instanceof Uint8Array) {
              vncSocket.send(payload)
            }
          })
          data.upstream.addEventListener("close", (event) => {
            if (data.closed) return
            data.closed = true
            if (vncSocket.readyState === WebSocket.OPEN || vncSocket.readyState === WebSocket.CONNECTING) {
              vncSocket.close(safeWsCloseCode(event.code), event.reason.slice(0, 120))
            }
          })
          data.upstream.addEventListener("error", () => {
            if (data.closed) return
            data.closed = true
            if (vncSocket.readyState === WebSocket.OPEN || vncSocket.readyState === WebSocket.CONNECTING) {
              vncSocket.close(1011, "upstream vnc error")
            }
          })
          return
        }
        const protoSocket = socket as ServerWebSocket<Connection>
        sockets.add(protoSocket)
        protoSocket.data.deadline = setTimeout(() => {
          if (protoSocket.data.principal === null) protoSocket.close(POLICY_VIOLATION, "authentication timed out")
        }, AUTH_DEADLINE_MS)
      },
      async message(socket, raw) {
        if (isVncConnection(socket.data)) {
          const data = socket.data
          if (data.closed) return
          const payload = typeof raw === "string" ? raw : new Uint8Array(raw)
          if (data.upstream.readyState === WebSocket.OPEN) {
            data.upstream.send(payload)
          } else if (data.upstream.readyState === WebSocket.CONNECTING) {
            const bytes = typeof payload === "string" ? Buffer.byteLength(payload, "utf8") : payload.byteLength
            if (data.pendingBytes + bytes > MAX_VNC_PENDING_BYTES) {
              data.closed = true
              try {
                data.upstream.close(1008, "pending buffer exceeded")
              } catch {}
              socket.close(POLICY_VIOLATION, "pending buffer exceeded")
              return
            }
            data.pending.push(payload)
            data.pendingBytes += bytes
          } else {
            data.closed = true
            socket.close(1000, "upstream closed")
          }
          return
        }
        const protoSocket = socket as ServerWebSocket<Connection>
        let parsed: unknown
        try {
          parsed = JSON.parse(typeof raw === "string" ? raw : raw.toString())
        } catch {
          const failure = error(ErrorCode.parseError, "the message is not JSON")
          return protoSocket.data.principal === null ? refuse(protoSocket, null, failure) : fail(protoSocket, null, failure)
        }
        const request = decodeRequest(parsed)
        if (Result.isFailure(request)) {
          const id = (parsed as { id?: unknown })?.id
          const failure = error(ErrorCode.invalidRequest, "the message is not a JSON-RPC 2.0 request")
          const replyId = typeof id === "string" || Number.isInteger(id) ? (id as RequestId) : null
          return protoSocket.data.principal === null ? refuse(protoSocket, replyId, failure) : fail(protoSocket, replyId, failure)
        }
        const principal = protoSocket.data.principal
        if (principal === null) return traced(request.success, () => authenticateConnection(protoSocket, request.success))
        return traced(request.success, () => handle(protoSocket, request.success, principal))
      },
      close(socket, code, reason) {
        if (isVncConnection(socket.data)) {
          const vncSocket = socket as ServerWebSocket<VncConnection>
          const data = vncSocket.data
          vncSockets.delete(vncSocket)
          if (!data.closed) {
            data.closed = true
            data.pending = []
            data.pendingBytes = 0
            if (data.upstream.readyState === WebSocket.OPEN || data.upstream.readyState === WebSocket.CONNECTING) {
              try {
                data.upstream.close(safeWsCloseCode(code), reason.slice(0, 120))
              } catch {}
            }
          }
          return
        }
        const protoSocket = socket as ServerWebSocket<Connection>
        sockets.delete(protoSocket)
        if (protoSocket.data.deadline !== null) clearTimeout(protoSocket.data.deadline)
        options.onClose?.(protoSocket.data)
      },
    },
  })

  let dataVersion = -1
  const checkRevocations = () => {
    const version = options.db.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version ?? 0
    if (version === dataVersion) return
    dataVersion = version
    for (const socket of sockets) {
      const principal = socket.data.principal
      if (principal !== null && !principalActive(options.db, principal)) {
        socket.close(POLICY_VIOLATION, "the API token was revoked")
      }
    }
    for (const vncSocket of vncSockets) {
      if (!principalActive(options.db, vncSocket.data.principal)) {
        vncSocket.close(POLICY_VIOLATION, "the API token was revoked")
      }
    }
  }
  const port = server.port
  if (port === undefined) {
    server.stop(true)
    throw new Error("the WebSocket server listens on no TCP port")
  }
  const revocationTimer = setInterval(checkRevocations, REVOCATION_CHECK_MS)

  return {
    url: protocolUrl(options.hostname, port),
    stop: async () => {
      clearInterval(revocationTimer)
      for (const socket of sockets) socket.close(1001, "the server is stopping")
      for (const vncSocket of vncSockets) vncSocket.close(1001, "the server is stopping")
      await server.stop(true)
    },
  }
}
