import type { Database } from "bun:sqlite"
import type { Server, ServerWebSocket } from "bun"
import { context as otelContext } from "@opentelemetry/api"
import { Result, Schema } from "effect"
import {
  ARTIFACT_BUNDLE_PATH,
  AUTH_METHODS_PATH,
  AnyRequest,
  ErrorCode,
  PROTOCOL_PATH,
  PROTOCOL_VERSIONS,
  OWNER_IDENTITY_PATH,
  PASSWORD_SIGN_IN_PATH,
  RETAINED_CONTENT_PATH,
  SIGN_IN_CALLBACK_PATH,
  SIGN_IN_START_PATH,
  STAGED_UPLOAD_CONTENT_PATH,
  authMethods,
  methods,
  unsupportedVersionError,
  type ErrorObject,
  type MethodName,
  type ParamsOf,
  type RequestId,
  type ResultOf,
  type Sender,
} from "@ashe-agent/protocol"
import { authenticate, createLogin, principalActive, refresh, type AuthenticateResult } from "../auth/credentials.ts"
import { GithubSignIn, type GithubSignInConfig } from "../auth/github.ts"
import { PASSWORD_REQUEST_LIMIT_BYTES, PasswordSignIn, type PasswordSignInConfig } from "../auth/password.ts"
import { emitLog, endSpan, startSpan, withSpan, type ErrorClass } from "../telemetry/signals.ts"
import { harnessIdentity } from "../store/identity.ts"

/** How long a connection may wait before its first message, which must authenticate it. */
export const AUTH_DEADLINE_MS = 10_000

/** How often the server checks whether a connection's login or API token was revoked. */
export const REVOCATION_CHECK_MS = 1_000

/** The WebSocket close code for a connection refused by authentication or policy. */
export const POLICY_VIOLATION = 1008

/** The error class of a protocol error code. */
const errorClassOf = (code: number): ErrorClass => {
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
  readonly origins: ReadonlyArray<string>
  /** The GitHub OAuth app the owner signs in through; null removes the GitHub routes. */
  readonly github: GithubSignInConfig | null
  /** The development password the owner signs in with; null removes the password route. */
  readonly password: PasswordSignInConfig | null
  /** The owner's user ID, carried by every login either sign-in creates; null in API-token-only mode. */
  readonly ownerId: number | null
  readonly handlers: Handlers
  /** Reads one authenticated retained original for the content download endpoint. */
  readonly retainedOriginal?: (
    sessionId: string,
    contentId: string,
    referenceId: string,
  ) => RetainedOriginalResult
  /** Reads one owner-scoped finalized upload original for composer previews. */
  readonly stagedUploadOriginal?: (principal: Sender, uploadId: string) => RetainedOriginalResult
  /** Reads one compiled custom artifact ES module bundle for sandboxed iframe execution. */
  readonly artifactBundle?: (artifactId: string, revision: number) => RetainedOriginalResult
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

/**
 * Serves the protocol on one WebSocket path, sign-in discovery and GitHub or
 * development password sign-in on their HTTP paths, and authenticated owner
 * identity and retained content downloads; every other path is not found. A
 * connection's first message must authenticate it within `AUTH_DEADLINE_MS`;
 * any other first message, a failed authentication, or an unsupported version
 * closes it.
 */
export const startWebSocketServer = (options: WebSocketServerOptions): WebSocketServer => {
  const now = options.now ?? Date.now
  const signIn = options.github === null ? null : new GithubSignIn(options.github, options.origins, now)
  const passwordSignIn = options.password === null ? null : new PasswordSignIn(options.password, now)
  const ownerId = options.ownerId
  const sockets = new Set<ServerWebSocket<Connection>>()
  const noStore = {
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    Vary: "Origin, Authorization",
  } as const
  const originHeaders = (origin: string | null): Record<string, string> | null =>
    origin === null
      ? {}
      : options.origins.includes(origin)
        ? { "Access-Control-Allow-Origin": origin, Vary: "Origin, Authorization" }
        : null
  const authorized = (request: Request): AuthenticateResult => {
    const authorization = request.headers.get("authorization")
    if (authorization === null || !authorization.startsWith("Bearer ")) return { ok: false }
    const outcome = authenticate(options.db, authorization.slice("Bearer ".length), ownerId, now())
    return outcome.ok && principalActive(options.db, outcome.principal, ownerId) ? outcome : { ok: false }
  }
  const withNoStore = (headers: Readonly<Record<string, string>> = {}) => ({ ...noStore, ...headers })
  const withSignInHeaders = (headers: Readonly<Record<string, string>> = {}) =>
    withNoStore({ "Referrer-Policy": "no-referrer", ...headers })
  const json = (body: unknown, status: number, headers: Readonly<Record<string, string>> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: withNoStore({ "Content-Type": "application/json; charset=utf-8", ...headers }),
    })
  const readBoundedBody = async (request: Request, limit: number): Promise<string | null> => {
    if (request.body === null) return ""
    const reader = request.body.getReader()
    const chunks: Array<Uint8Array> = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > limit) {
          await reader.cancel()
          return null
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    return new TextDecoder().decode(Buffer.concat(chunks, total))
  }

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
    const value = params.success as { protocolVersion: number }
    const exchangeUserId =
      method === "auth.exchange"
        ? (signIn?.exchange((value as unknown as ParamsOf<"auth.exchange">).code, (value as unknown as ParamsOf<"auth.exchange">).verifier) ??
          passwordSignIn?.exchange((value as unknown as ParamsOf<"auth.exchange">).code, (value as unknown as ParamsOf<"auth.exchange">).verifier) ??
          null)
        : null
    if (!(PROTOCOL_VERSIONS as ReadonlyArray<number>).includes(value.protocolVersion)) {
      return refusing(unsupportedVersionError())
    }
    let result: { principal: Sender } & Record<string, unknown>
    if (method === "auth.exchange") {
      const githubUserId = exchangeUserId
      if (ownerId === null || githubUserId === null || githubUserId !== ownerId) {
        return refusing(error(ErrorCode.authenticationFailed, "invalid sign-in code"))
      }
      result = { ...createLogin(options.db, githubUserId, now()) }
    } else if (method === "auth.refresh") {
      const outcome = refresh(options.db, (value as unknown as ParamsOf<"auth.refresh">).refreshToken, ownerId, now())
      if (!outcome.ok) return refusing(error(ErrorCode.authenticationFailed, "invalid refresh token"))
      result = { ...outcome.tokens }
    } else {
      const outcome = authenticate(options.db, (value as unknown as ParamsOf<"auth.authenticate">).token, ownerId, now())
      if (!outcome.ok) return refusing(error(ErrorCode.authenticationFailed, "invalid token"))
      result = { principal: outcome.principal }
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
    // A method name the protocol does not define is client input, so it is not recorded.
    const method = Object.hasOwn(methods, request.method) ? request.method : "unknown"
    const span = startSpan("ashe_agent.request", { "rpc.method": method })
    let failed: ErrorObject | null = null
    try {
      failed = await otelContext.with(withSpan(span), handle)
    } finally {
      endSpan(span, {}, failed === null ? undefined : errorClassOf(failed.code))
    }
  }

  /** Handles one request after authentication, returning the error it answered with, if any. */
  const handle = async (socket: ServerWebSocket<Connection>, request: AnyRequest, principal: Sender): Promise<ErrorObject | null> => {
    const failWith = (failure: ErrorObject) => {
      fail(socket, request.id, failure)
      return failure
    }
    if (!principalActive(options.db, principal, ownerId)) {
      const failure = error(ErrorCode.unauthenticated, "the login or API token was revoked")
      refuse(socket, request.id, failure)
      return failure
    }
    if ((authMethods as ReadonlyArray<string>).includes(request.method)) {
      return failWith(error(ErrorCode.invalidRequest, "the connection is already authenticated"))
    }
    const name = request.method as Exclude<MethodName, (typeof authMethods)[number]>
    const handler = Object.hasOwn(methods, name) ? (options.handlers[name] as Handler<typeof name> | undefined) : undefined
    if (handler === undefined) return failWith(error(ErrorCode.methodNotFound, `unknown method ${request.method}`))
    const params = Schema.decodeUnknownResult(methods[name].params as Schema.Codec<any, unknown>)(request.params ?? {}, {
      onExcessProperty: "error",
    })
    if (Result.isFailure(params)) return failWith(error(ErrorCode.invalidParams, params.failure.message))
    try {
      const after: Array<() => void> = []
      const result = await handler(params.success, {
        principal,
        connection: socket.data,
        notify: (message) => send(socket, message),
        afterResponse: (action) => after.push(action),
      })
      respond(socket, request.id, result)
      for (const action of after) action()
      return null
    } catch (failure) {
      if (failure instanceof ProtocolError) return failWith(failure.error)
      emitLog("ashe_agent.request.internal_error", { "rpc.method": request.method, "error.type": "internal" })
      options.onInternalError?.(request.method, failure)
      return failWith(error(ErrorCode.internalError, "internal error"))
    }
  }

  const server: Server<Connection> = Bun.serve<Connection>({
    hostname: options.hostname,
    port: options.port,
    async fetch(request, server) {
      const url = new URL(request.url)
      if (url.pathname === SIGN_IN_START_PATH || url.pathname === SIGN_IN_CALLBACK_PATH) {
        if (request.method !== "GET") {
          return new Response("method not allowed", {
            status: 405,
            headers: withSignInHeaders({ Allow: "GET" }),
          })
        }
        if (signIn === null) return new Response("not found", { status: 404, headers: withSignInHeaders() })
        return url.pathname === SIGN_IN_START_PATH ? signIn.start(url) : signIn.callback(url)
      }
      if (url.pathname === AUTH_METHODS_PATH) {
        const cors = originHeaders(request.headers.get("origin"))
        if (cors === null) return new Response("origin not allowed", { status: 403, headers: withSignInHeaders() })
        if (request.method === "OPTIONS") {
          return new Response(null, {
            status: 204,
            headers: withSignInHeaders({
              ...cors,
              "Access-Control-Allow-Methods": "GET",
              "Access-Control-Max-Age": "0",
            }),
          })
        }
        if (request.method !== "GET") {
          return new Response("method not allowed", { status: 405, headers: withSignInHeaders({ ...cors, Allow: "GET" }) })
        }
        return json(
          { github: signIn !== null, password: passwordSignIn !== null },
          200,
          { ...cors, "Referrer-Policy": "no-referrer" },
        )
      }
      if (url.pathname === PASSWORD_SIGN_IN_PATH) {
        const cors = originHeaders(request.headers.get("origin"))
        if (cors === null) return new Response("origin not allowed", { status: 403, headers: withSignInHeaders() })
        if (request.method === "OPTIONS") {
          return new Response(null, {
            status: 204,
            headers: withSignInHeaders({
              ...cors,
              "Access-Control-Allow-Methods": "POST",
              "Access-Control-Allow-Headers": "Content-Type",
              "Access-Control-Max-Age": "0",
            }),
          })
        }
        if (passwordSignIn === null) return new Response("not found", { status: 404, headers: withSignInHeaders(cors) })
        if (request.method !== "POST") {
          return new Response("method not allowed", { status: 405, headers: withSignInHeaders({ ...cors, Allow: "POST" }) })
        }
        const length = Number(request.headers.get("content-length") ?? "0")
        if (!Number.isSafeInteger(length) || length < 0 || length > PASSWORD_REQUEST_LIMIT_BYTES) {
          return new Response("password exchange too large", { status: 413, headers: withSignInHeaders(cors) })
        }
        let body: unknown
        try {
          const text = await readBoundedBody(request, PASSWORD_REQUEST_LIMIT_BYTES)
          if (text === null) {
            return new Response("password exchange too large", { status: 413, headers: withSignInHeaders(cors) })
          }
          body = JSON.parse(text)
        } catch {
          return new Response("password exchange must be a JSON object", { status: 400, headers: withSignInHeaders(cors) })
        }
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          return new Response("password exchange must be a JSON object", { status: 400, headers: withSignInHeaders(cors) })
        }
        const { origin, challenge, password } = body as Record<string, unknown>
        const result = passwordSignIn.start(typeof origin === "string" ? origin : null, options.origins, challenge, password)
        const signInCors = { ...cors, "Referrer-Policy": "no-referrer" }
        switch (result.outcome) {
          case "signed_in":
            return json({ signIn: result.code }, 200, signInCors)
          case "wrong_password":
            return json({ code: "authentication_failed", message: "incorrect password" }, 401, signInCors)
          case "sign_in_throttled":
            return json({ code: "sign_in_throttled", message: "too many attempts; try again in a minute" }, 429, signInCors)
          default:
            return new Response(result.outcome === "origin_not_allowed" ? "origin not allowed" : "invalid sign-in request", {
              status: 400,
              headers: withSignInHeaders(cors),
            })
        }
      }
      if (
        url.pathname === OWNER_IDENTITY_PATH ||
        url.pathname.startsWith(`${RETAINED_CONTENT_PATH}/`) ||
        url.pathname.startsWith(`${STAGED_UPLOAD_CONTENT_PATH}/`) ||
        url.pathname.startsWith(`${ARTIFACT_BUNDLE_PATH}/`)
      ) {
        const cors = originHeaders(request.headers.get("origin"))
        if (cors === null) return new Response("origin not allowed", { status: 403, headers: withNoStore() })
        if (request.method === "OPTIONS") {
          return new Response(null, {
            status: 204,
            headers: withNoStore({
              ...cors,
              "Access-Control-Allow-Methods": "GET",
              "Access-Control-Allow-Headers": "Authorization",
              "Access-Control-Max-Age": "0",
            }),
          })
        }
        if (request.method !== "GET") {
          return json(
            { code: "method_not_allowed", message: "only GET is supported" },
            405,
            { ...cors, Allow: "GET" },
          )
        }
        const auth = authorized(request)
        if (!auth.ok) {
          return json(
            { code: "unauthenticated", message: "a valid bearer credential is required" },
            401,
            { ...cors, "WWW-Authenticate": "Bearer" },
          )
        }
        if (url.pathname === OWNER_IDENTITY_PATH) {
          return json(
            { principal: auth.principal, credentialExpiresAt: auth.credentialExpiresAt, harnessId: harnessIdentity(options.db) },
            200,
            cors,
          )
        }
        const serveOriginal = (original: RetainedOriginalResult) => {
          if (original.status === "missing") {
            return json({ code: "not_found", message: original.message }, 404, cors)
          }
          if (original.status === "unavailable") {
            return json({ code: "representation_unavailable", message: original.message }, 409, cors)
          }
          const filename = original.filename.replace(/[\r\n"\\]/g, "_").replace(/[^\x20-\x7e]/g, "_")
          const mediaType =
            original.mediaType.replace(/[^\x20-\x7e]/g, "").trim() || "application/octet-stream"
          return new Response(original.bytes, {
            status: 200,
            headers: withNoStore({
              ...cors,
              "Content-Type": mediaType,
              "Content-Disposition": `attachment; filename="${filename || "download"}"`,
              "X-Content-Type-Options": "nosniff",
              "Content-Security-Policy": "default-src 'none'; sandbox",
            }),
          })
        }
        if (url.pathname.startsWith(`${STAGED_UPLOAD_CONTENT_PATH}/`)) {
          const uploadParts = url.pathname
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
            return json({ code: "not_found", message: "no staged upload at this address" }, 404, cors)
          }
          if (options.stagedUploadOriginal === undefined) {
            return json({ code: "not_found", message: "staged upload content is unavailable" }, 404, cors)
          }
          return serveOriginal(options.stagedUploadOriginal(auth.principal, uploadParts[0]!))
        }
        if (url.pathname.startsWith(`${ARTIFACT_BUNDLE_PATH}/`)) {
          const bundleParts = url.pathname
            .slice(ARTIFACT_BUNDLE_PATH.length + 1)
            .split("/")
            .map((part) => {
              try {
                return decodeURIComponent(part)
              } catch {
                return ""
              }
            })
          const revisionText = bundleParts[2] ?? ""
          const revisionNum = /^[1-9]\d*$/.test(revisionText) ? Number(revisionText) : NaN
          if (
            bundleParts.length !== 4 ||
            bundleParts[0] === "" ||
            bundleParts[1] !== "revisions" ||
            !Number.isSafeInteger(revisionNum) ||
            bundleParts[3] !== "bundle"
          ) {
            return json({ code: "not_found", message: "no artifact bundle at this address" }, 404, cors)
          }
          if (options.artifactBundle === undefined) {
            return json({ code: "not_found", message: "artifact bundles are unavailable" }, 404, cors)
          }
          return serveOriginal(options.artifactBundle(bundleParts[0]!, revisionNum))
        }
        const parts = url.pathname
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
          return json({ code: "not_found", message: "no retained content at this address" }, 404, cors)
        }
        if (options.retainedOriginal === undefined) {
          return json({ code: "not_found", message: "retained content is unavailable" }, 404, cors)
        }
        return serveOriginal(options.retainedOriginal(parts[0]!, parts[1]!, parts[2]!))
      }
      if (url.pathname !== PROTOCOL_PATH) return new Response("not found", { status: 404 })
      const origin = request.headers.get("origin")
      if (origin !== null && !options.origins.includes(origin)) return new Response("origin not allowed", { status: 403 })
      const connection: Connection = { id: crypto.randomUUID(), principal: null, authenticating: false, deadline: null }
      if (server.upgrade(request, { data: connection })) return undefined
      return new Response("a WebSocket upgrade is required", { status: 426 })
    },
    websocket: {
      open(socket) {
        sockets.add(socket)
        socket.data.deadline = setTimeout(() => {
          if (socket.data.principal === null) socket.close(POLICY_VIOLATION, "authentication timed out")
        }, AUTH_DEADLINE_MS)
      },
      async message(socket, raw) {
        let parsed: unknown
        try {
          parsed = JSON.parse(typeof raw === "string" ? raw : raw.toString())
        } catch {
          const failure = error(ErrorCode.parseError, "the message is not JSON")
          return socket.data.principal === null ? refuse(socket, null, failure) : fail(socket, null, failure)
        }
        const request = decodeRequest(parsed)
        if (Result.isFailure(request)) {
          const id = (parsed as { id?: unknown })?.id
          const failure = error(ErrorCode.invalidRequest, "the message is not a JSON-RPC 2.0 request")
          const replyId = typeof id === "string" || Number.isInteger(id) ? (id as RequestId) : null
          return socket.data.principal === null ? refuse(socket, replyId, failure) : fail(socket, replyId, failure)
        }
        const principal = socket.data.principal
        if (principal === null) return traced(request.success, () => authenticateConnection(socket, request.success))
        return traced(request.success, () => handle(socket, request.success, principal))
      },
      close(socket) {
        sockets.delete(socket)
        if (socket.data.deadline !== null) clearTimeout(socket.data.deadline)
        options.onClose?.(socket.data)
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
      if (principal !== null && !principalActive(options.db, principal, ownerId)) {
        socket.close(POLICY_VIOLATION, "the login or API token was revoked")
      }
    }
  }
  // Bun leaves the port undefined only for a unix socket, which this server never listens on.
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
      await server.stop(true)
    },
  }
}
