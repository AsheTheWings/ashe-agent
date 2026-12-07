import { randomUUID } from "node:crypto"
import { existsSync, readFileSync, statSync } from "node:fs"
import { extname, join, resolve, sep } from "node:path"
import type { ServerWebSocket } from "bun"
import { AuthenticationError, MAX_MESSAGE_BYTES, originAllowed, validateCredential } from "./auth.ts"
import { DiagnosticError, exportDiagnostics, parseDiagnostics } from "./diagnostics.ts"
import { readMigrationStatus, type Migration } from "./migrations.ts"
import {
  HARNESS_WS_PATH,
  HarnessWebSocketRelay,
  isHarnessHttpProxyPath,
  proxyHarnessHttpRequest,
  proxyOriginAllowed,
  type ProxyLimits,
} from "./proxy.ts"
import { WebArtifactServiceError, type WebArtifactService } from "./artifacts/service.ts"
import { ArtifactStoreError } from "./artifacts/store.ts"
import type { WebStore } from "./store.ts"
import { WebStoreError } from "./store.ts"
import { isSpaRoute } from "@ashe-agent/web-shared/routes"
import {
  WEB_ARTIFACTS_PATH,
  WEB_SESSIONS_PATH,
  parseArtifactCommandResult,
  type ArtifactCommandResult,
  type SessionWindowTarget,
} from "@ashe-agent/web-shared/artifacts"
import {
  WEB_ARTIFACT_SANDBOX_PATH,
  buildArtifactSandboxCsp,
  buildArtifactSandboxShellHtml,
  randomSandboxNonce,
  validateArtifactSandboxAllowlist,
} from "@ashe-agent/web-shared/artifact-sandbox-shell"
import {
  WEB_CHESS_ASSETS_PATH,
  WEB_CHESS_PATH,
  type ChessArrow,
  type ChessGameMode,
  type ChessGameStatus,
  type ChessGlyph,
  type ChessHighlight,
  type ChessMoveClassification,
  type ChessSeats,
  type ChessSide,
} from "@ashe-agent/web-chess/shared"
import {
  ChessServiceError,
  endChessSpan,
  readChessMigrationStatus,
  startChessSpan,
  type ChessAssetCatalogLoader,
  type ChessMigration,
  type ChessService,
  type ChessStore,
} from "@ashe-agent/web-chess/server"
import {
  WEB_DIAGNOSTICS_PATH,
  WEB_HEALTH_PATH,
  WEB_IDENTITY_PATH,
  WEB_PROTOCOL_VERSION,
  WEB_STATE_PATH,
  type WebClientMessage,
  type WebCommand,
  type WebIdentity,
  type WebServerMessage,
} from "@ashe-agent/web-shared/web-state"

type WebStateSocketData = {
  readonly kind: "web-state"
  identity: WebIdentity | null
  token: string | null
  validatedAt: number
  deadline: ReturnType<typeof setTimeout> | null
  readonly mounts: Map<string, number>
}

type HarnessProxySocketData = {
  readonly kind: "harness-proxy"
  readonly origin: string | null
  relay: HarnessWebSocketRelay | null
}

type SocketData = WebStateSocketData | HarnessProxySocketData

type PendingArtifactCommand = {
  readonly socket: ServerWebSocket<WebStateSocketData>
  readonly mountKey: string
  readonly timer: ReturnType<typeof setTimeout>
  readonly onAbort: () => void
  readonly signal: AbortSignal
  readonly resolve: (result: ArtifactCommandResult) => void
}

const AUTH_DEADLINE_MS = 10_000
const VALIDATION_TTL_MS = 5_000
const DEFAULT_ARTIFACT_COMMAND_TIMEOUT_MS = 30_000
const ARTIFACT_STATE_ENVELOPE_BYTES = 16_384
const ARTIFACT_CONTROL_BODY_BYTES = 32_768

const mountKeyFor = (sessionId: string, artifactId: string): string => `${sessionId}\0${artifactId}`

const safeDispositionName = (artifactId: string, revision: number): string =>
  `${artifactId.replace(/[^A-Za-z0-9._-]/g, "_")}-r${revision}.js`

const decodeSegment = (segment: string): string | null => {
  try {
    const decoded = decodeURIComponent(segment)
    return decoded === "" ? null : decoded
  } catch {
    return null
  }
}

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

const readBoundedJson = async (
  request: Request,
  limit: number,
): Promise<{ readonly ok: true; readonly body: unknown } | { readonly ok: false; readonly response: Response }> => {
  const lengthHeader = request.headers.get("content-length")
  if (lengthHeader !== null) {
    const length = Number(lengthHeader)
    if (!Number.isSafeInteger(length) || length < 0 || length > limit) {
      return { ok: false, response: json({ code: "too_large", message: `request body exceeds ${limit} bytes` }, 413) }
    }
  }
  const text = await readBoundedBody(request, limit)
  if (text === null) {
    return { ok: false, response: json({ code: "too_large", message: `request body exceeds ${limit} bytes` }, 413) }
  }
  try {
    return { ok: true, body: JSON.parse(text) }
  } catch {
    return { ok: false, response: json({ code: "invalid", message: "malformed JSON body" }, 400) }
  }
}

export type WebServerOptions = {
  readonly hostname: string
  readonly port: number
  readonly harnessUrl: string
  readonly origins: ReadonlyArray<string>
  readonly assetsDir: string | null
  readonly store: WebStore
  readonly migrations: ReadonlyArray<Migration>
  readonly revision: string
  readonly now: () => number
  readonly authDeadlineMs?: number
  readonly proxyLimits?: ProxyLimits
  readonly artifacts?: WebArtifactService
  readonly artifactCommandTimeoutMs?: number
  readonly chess?: ChessService
  readonly chessAssets?: ChessAssetCatalogLoader
  readonly chessStore?: ChessStore
  readonly chessMigrations?: ReadonlyArray<ChessMigration>
}

const contentTypes: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".pfb": "application/octet-stream",
  ".bcmap": "application/octet-stream",
  ".icc": "application/vnd.iccprofile",
  ".wasm": "application/wasm",
  ".ico": "image/x-icon",
}

const securityHeaders = {
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self' ws: wss:; frame-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
} as const

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...securityHeaders, ...headers },
  })

const bearer = (request: Request): string | null => {
  const header = request.headers.get("authorization")
  if (header === null || !header.startsWith("Bearer ")) return null
  const token = header.slice(7).trim()
  return token === "" ? null : token
}

const hashed = (path: string) => /(?:^|[-.])[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(path)

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const artifactErrorResponse = (error: unknown): Response => {
  if (error instanceof ArtifactStoreError) {
    const status =
      error.code === "not_found" ? 404 : error.code === "conflict" ? 409 : error.code === "limit" ? 413 : 400
    return json({ code: error.code, message: error.message }, status)
  }
  if (error instanceof WebArtifactServiceError) {
    const status =
      error.code === "not_found"
        ? 404
        : error.code === "conflict"
          ? 409
          : error.code === "rate_limited"
            ? 429
            : error.code === "unavailable"
              ? 503
              : error.code === "limit"
                ? 413
                : 400
    const headers: Record<string, string> =
      error.code === "rate_limited" && error.retryAfterMs !== undefined
        ? { "retry-after": String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))) }
        : {}
    return json({ code: error.code, message: error.message }, status, headers)
  }
  return json({ code: "internal", message: error instanceof Error ? error.message : "internal error" }, 500)
}

const chessErrorResponse = (error: unknown): Response => {
  if (error instanceof ChessServiceError) {
    const status =
      error.code === "not_found"
        ? 404
        : error.code === "conflict" || error.code === "wrong_seat"
          ? 409
          : error.code === "rate_limited"
            ? 429
            : error.code === "engine_unavailable" || error.code === "engine_busy" || error.code === "unavailable"
              ? 503
              : error.code === "engine_timeout"
                ? 504
                : error.code === "engine_failed"
                  ? 502
                  : 400
    return json({ code: error.code, message: error.message }, status)
  }
  return json({ code: "internal", message: error instanceof Error ? error.message : "internal error" }, 500)
}

export class WebServer {
  readonly server: ReturnType<typeof Bun.serve<SocketData>>
  private readonly sockets = new Set<ServerWebSocket<WebStateSocketData>>()
  private readonly proxySockets = new Set<ServerWebSocket<HarnessProxySocketData>>()
  private readonly intake = new Map<string, { count: number; resetAt: number }>()
  private readonly pendingArtifactCommands = new Map<string, PendingArtifactCommand>()
  private mountCounter = 0
  private validationTimer: ReturnType<typeof setInterval> | null = null
  private broadcastQueue: Promise<void> = Promise.resolve()

  constructor(private readonly options: WebServerOptions) {
    const root = options.assetsDir === null ? null : resolve(options.assetsDir)
    this.server = Bun.serve<SocketData>({
      hostname: options.hostname,
      port: options.port,
      fetch: async (request, server) => {
        const url = new URL(request.url)
        if (url.pathname === WEB_STATE_PATH) {
          if (!originAllowed(request.headers.get("origin"), options.origins)) return new Response("forbidden", { status: 403 })
          const data: WebStateSocketData = {
            kind: "web-state",
            identity: null,
            token: null,
            validatedAt: 0,
            deadline: null,
            mounts: new Map(),
          }
          return server.upgrade(request, { data }) ? undefined : new Response("upgrade required", { status: 426 })
        }
        if (url.pathname === HARNESS_WS_PATH) {
          const origin = request.headers.get("origin")
          if (!proxyOriginAllowed(origin, options.origins)) {
            return new Response("forbidden", { status: 403, headers: { "cache-control": "no-store" } })
          }
          const data: HarnessProxySocketData = { kind: "harness-proxy", origin, relay: null }
          return server.upgrade(request, { data })
            ? undefined
            : new Response("upgrade required", { status: 426, headers: { "cache-control": "no-store" } })
        }
        if (isHarnessHttpProxyPath(url.pathname)) {
          return proxyHarnessHttpRequest(request, options.harnessUrl, options.origins)
        }
        if (url.pathname === WEB_HEALTH_PATH) {
          let webState: "current" | "pending" | "drifted" = "current"
          try {
            const status = readMigrationStatus(this.options.store.database(), options.migrations)
            webState = status.pending.length === 0 ? "current" : "pending"
          } catch {
            webState = "drifted"
          }
          let chessState: "current" | "pending" | "drifted" = "current"
          if (options.chessStore !== undefined) {
            try {
              const chessStatus = readChessMigrationStatus(options.chessStore.database(), options.chessMigrations)
              chessState = chessStatus.pending.length === 0 ? "current" : "pending"
            } catch {
              chessState = "drifted"
            }
          }
          const ready = webState === "current" && chessState === "current"
          return json(
            {
              ready,
              database: webState,
              chessDatabase: chessState,
              protocolVersion: WEB_PROTOCOL_VERSION,
              revision: options.revision,
            },
            ready ? 200 : 503,
          )
        }
        if (url.pathname === WEB_IDENTITY_PATH) return this.identity(request)
        if (url.pathname === WEB_DIAGNOSTICS_PATH) return this.diagnostics(request)
        if (url.pathname === WEB_CHESS_PATH || url.pathname.startsWith(`${WEB_CHESS_PATH}/`)) {
          return this.handleChessHttp(request, url)
        }
        if (
          url.pathname === WEB_ARTIFACTS_PATH ||
          url.pathname.startsWith(`${WEB_ARTIFACTS_PATH}/`) ||
          url.pathname.startsWith(`${WEB_SESSIONS_PATH}/`)
        ) {
          return this.handleArtifactsHttp(request, url)
        }
        if (url.pathname === WEB_ARTIFACT_SANDBOX_PATH) {
          if (request.method !== "GET" && request.method !== "HEAD") {
            return new Response("method not allowed", { status: 405 })
          }
          const validated = validateArtifactSandboxAllowlist(url.searchParams.getAll("allow"))
          if (!validated.ok) {
            return new Response(validated.reason, {
              status: 400,
              headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
            })
          }
          const nonce = randomSandboxNonce()
          const html = buildArtifactSandboxShellHtml(nonce)
          return new Response(request.method === "HEAD" ? null : html, {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "content-security-policy": buildArtifactSandboxCsp(nonce, validated.origins),
              "x-content-type-options": "nosniff",
              "referrer-policy": "no-referrer",
              "x-frame-options": "SAMEORIGIN",
              "cache-control": "no-store",
            },
          })
        }
        if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed", { status: 405 })
        return this.staticAsset(url.pathname, root)
      },
      websocket: {
        open: (socket) => {
          if (socket.data.kind === "harness-proxy") {
            const proxySocket = socket as ServerWebSocket<HarnessProxySocketData>
            this.proxySockets.add(proxySocket)
            const relay = new HarnessWebSocketRelay(proxySocket, options.harnessUrl, proxySocket.data.origin, options.proxyLimits)
            proxySocket.data.relay = relay
            relay.start()
            return
          }
          const webSocket = socket as ServerWebSocket<WebStateSocketData>
          this.sockets.add(webSocket)
          webSocket.data.deadline = setTimeout(() => {
            if (webSocket.data.identity === null && webSocket.readyState === WebSocket.OPEN) {
              webSocket.close(4001, "authentication timed out")
            }
          }, options.authDeadlineMs ?? AUTH_DEADLINE_MS)
        },
        close: (socket, code, reason) => {
          if (socket.data.kind === "harness-proxy") {
            const proxySocket = socket as ServerWebSocket<HarnessProxySocketData>
            this.proxySockets.delete(proxySocket)
            proxySocket.data.relay?.handleClientClose(code, reason)
            proxySocket.data.relay = null
            return
          }
          const webSocket = socket as ServerWebSocket<WebStateSocketData>
          if (webSocket.data.deadline !== null) clearTimeout(webSocket.data.deadline)
          webSocket.data.deadline = null
          webSocket.data.mounts.clear()
          this.failPendingCommandsForSocket(webSocket, "browser client disconnected before completing artifact command")
          this.sockets.delete(webSocket)
        },
        message: (socket, message) => {
          if (socket.data.kind === "harness-proxy") {
            const proxySocket = socket as ServerWebSocket<HarnessProxySocketData>
            proxySocket.data.relay?.forwardClientMessage(message)
            return
          }
          void this.message(socket as ServerWebSocket<WebStateSocketData>, message)
        },
      },
    })
    this.validationTimer = setInterval(() => void this.revalidateSockets(), 10_000)
  }

  stop() {
    if (this.validationTimer !== null) clearInterval(this.validationTimer)
    this.validationTimer = null
    for (const requestId of [...this.pendingArtifactCommands.keys()]) {
      this.settlePendingCommand(requestId, {
        ok: false,
        code: "not_mounted",
        message: "web server stopped before completing artifact command",
      })
    }
    for (const socket of this.sockets) {
      if (socket.data.deadline !== null) clearTimeout(socket.data.deadline)
      socket.data.deadline = null
      socket.data.mounts.clear()
      socket.close(1001, "server stopping")
    }
    this.sockets.clear()
    for (const socket of this.proxySockets) {
      socket.data.relay?.stop(1001, "server stopping")
      socket.data.relay = null
    }
    this.proxySockets.clear()
    this.server.stop(true)
  }

  private send(socket: ServerWebSocket<WebStateSocketData>, message: unknown) {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
  }

  broadcast(changed: ReadonlyArray<{ readonly sessionId: string }>) {
    if (changed.length === 0) return
    this.broadcastMessage({ type: "web.update", revision: this.options.store.revision(), changed: changed as never })
  }

  /** Broadcasts one live web-state event to all authenticated connected Web Clients. */
  broadcastMessage(message: WebServerMessage) {
    this.broadcastQueue = this.broadcastQueue
      .then(() => this.broadcastAuthorized(message))
      .catch(() => {})
  }

  private async broadcastAuthorized(message: WebServerMessage) {
    for (const socket of this.sockets) {
      if (socket.data.identity === null || socket.readyState !== WebSocket.OPEN) continue
      try {
        await this.currentIdentity(socket)
        this.send(socket, message)
      } catch {
        this.send(socket, { type: "web.error", code: "unauthenticated", message: "sign in again" })
        if (socket.readyState === WebSocket.OPEN) socket.close(4001, "credential is no longer authorized")
      }
    }
  }

  /** Dispatches a live `artifact_interact mode="client"` command to the newest mounted Web Client. */
  async dispatchArtifactCommand(input: {
    readonly sessionId: string
    readonly artifactId: string
    readonly command: string
    readonly args: unknown
    readonly signal: AbortSignal
  }): Promise<ArtifactCommandResult> {
    if (input.signal.aborted) {
      return { ok: false, code: "command_failed", message: "artifact command was canceled" }
    }
    const key = mountKeyFor(input.sessionId, input.artifactId)
    const candidates: Array<{ readonly socket: ServerWebSocket<WebStateSocketData>; readonly order: number }> = []
    for (const socket of this.sockets) {
      if (socket.data.identity === null || socket.readyState !== WebSocket.OPEN) continue
      const order = socket.data.mounts.get(key)
      if (order !== undefined) candidates.push({ socket, order })
    }
    candidates.sort((a, b) => b.order - a.order)

    let target: ServerWebSocket<WebStateSocketData> | null = null
    for (const candidate of candidates) {
      try {
        await this.currentIdentity(candidate.socket)
        if (candidate.socket.readyState === WebSocket.OPEN && candidate.socket.data.mounts.has(key)) {
          target = candidate.socket
          break
        }
      } catch {
        this.send(candidate.socket, { type: "web.error", code: "unauthenticated", message: "sign in again" })
        if (candidate.socket.readyState === WebSocket.OPEN) {
          candidate.socket.close(4001, "credential is no longer authorized")
        }
      }
    }
    if (target === null) {
      return {
        ok: false,
        code: "not_mounted",
        message: `artifact ${input.artifactId} is not mounted in any open browser client for session ${input.sessionId}`,
      }
    }
    if (input.signal.aborted) {
      return { ok: false, code: "command_failed", message: "artifact command was canceled" }
    }

    const requestId = randomUUID()
    const timeoutMs = this.options.artifactCommandTimeoutMs ?? DEFAULT_ARTIFACT_COMMAND_TIMEOUT_MS

    return await new Promise<ArtifactCommandResult>((resolve) => {
      const onAbort = () => {
        this.send(target, { type: "web.artifact.command.cancel", requestId, reason: "canceled" })
        this.settlePendingCommand(requestId, {
          ok: false,
          code: "command_failed",
          message: "artifact command was canceled",
        })
      }
      const timer = setTimeout(() => {
        this.send(target, { type: "web.artifact.command.cancel", requestId, reason: "timeout" })
        this.settlePendingCommand(requestId, {
          ok: false,
          code: "timeout",
          message: `artifact command timed out after ${timeoutMs} ms`,
        })
      }, timeoutMs)

      this.pendingArtifactCommands.set(requestId, {
        socket: target,
        mountKey: key,
        timer,
        onAbort,
        signal: input.signal,
        resolve,
      })
      input.signal.addEventListener("abort", onAbort, { once: true })
      this.send(target, {
        type: "web.artifact.command",
        requestId,
        sessionId: input.sessionId,
        artifactId: input.artifactId,
        command: input.command,
        args: input.args,
      })
    })
  }

  private settlePendingCommand(requestId: string, result: ArtifactCommandResult) {
    const pending = this.pendingArtifactCommands.get(requestId)
    if (pending === undefined) return
    this.pendingArtifactCommands.delete(requestId)
    clearTimeout(pending.timer)
    pending.signal.removeEventListener("abort", pending.onAbort)
    pending.resolve(result)
  }

  private failPendingCommandsForSocket(socket: ServerWebSocket<WebStateSocketData>, message: string) {
    for (const [requestId, pending] of [...this.pendingArtifactCommands.entries()]) {
      if (pending.socket === socket) {
        this.settlePendingCommand(requestId, { ok: false, code: "not_mounted", message })
      }
    }
  }

  private failPendingCommandsForMount(socket: ServerWebSocket<WebStateSocketData>, mountKey: string) {
    for (const [requestId, pending] of [...this.pendingArtifactCommands.entries()]) {
      if (pending.socket === socket && pending.mountKey === mountKey) {
        this.send(socket, { type: "web.artifact.command.cancel", requestId, reason: "unmounted" })
        this.settlePendingCommand(requestId, {
          ok: false,
          code: "not_mounted",
          message: "artifact unmounted before completing command",
        })
      }
    }
  }

  private async authenticateHttp(
    request: Request,
  ): Promise<{ readonly ok: true; readonly identity: WebIdentity; readonly token: string } | { readonly ok: false; readonly response: Response }> {
    if (!proxyOriginAllowed(request.headers.get("origin"), this.options.origins)) {
      return { ok: false, response: new Response("forbidden", { status: 403 }) }
    }
    const token = bearer(request)
    if (token === null) return { ok: false, response: json({ code: "unauthenticated" }, 401) }
    try {
      const identity = await validateCredential(this.options.harnessUrl, token, this.options.now)
      this.options.store.bind(identity.harnessId, this.options.now())
      return { ok: true, identity, token }
    } catch (error) {
      return {
        ok: false,
        response: json({ code: error instanceof AuthenticationError ? error.code : "unauthenticated" }, 401),
      }
    }
  }

  private async handleArtifactsHttp(request: Request, url: URL): Promise<Response> {
    const artifacts = this.options.artifacts
    if (artifacts === undefined) {
      return json({ code: "unavailable", message: "artifacts are not configured" }, 503)
    }
    const auth = await this.authenticateHttp(request)
    if (!auth.ok) return auth.response

    const pathname = url.pathname
    try {
      // GET /v1/web/artifacts
      if (pathname === WEB_ARTIFACTS_PATH) {
        if (request.method !== "GET") return new Response("method not allowed", { status: 405 })
        const sessionId = url.searchParams.get("sessionId") ?? undefined
        const scopeParam = url.searchParams.get("scope")
        if (scopeParam !== null && scopeParam !== "session" && scopeParam !== "all") {
          return json({ code: "invalid", message: "scope must be 'session' or 'all'" }, 400)
        }
        const scope = scopeParam ?? (sessionId === undefined ? "all" : "session")
        return json({ artifacts: artifacts.list({ ...(sessionId === undefined ? {} : { sessionId }), scope }) })
      }

      // /v1/web/artifacts/...
      if (pathname.startsWith(`${WEB_ARTIFACTS_PATH}/`)) {
        const parts = pathname.slice(WEB_ARTIFACTS_PATH.length + 1).split("/")
        const artifactId = parts[0] === undefined ? null : decodeSegment(parts[0])
        if (artifactId === null) return json({ code: "invalid", message: "invalid artifact id" }, 400)

        // GET/DELETE /v1/web/artifacts/:id
        if (parts.length === 1) {
          if (request.method === "GET") {
            const includeSource = url.searchParams.get("includeSource") === "true"
            return json({ artifact: artifacts.get(artifactId, includeSource) })
          }
          if (request.method === "DELETE") {
            return json(artifacts.delete(artifactId))
          }
          return new Response("method not allowed", { status: 405 })
        }

        // PUT /v1/web/artifacts/:id/state
        if (parts.length === 2 && parts[1] === "state") {
          if (request.method !== "PUT") return new Response("method not allowed", { status: 405 })
          const parsed = await readBoundedJson(request, artifacts.maxStateBytes + ARTIFACT_STATE_ENVELOPE_BYTES)
          if (!parsed.ok) return parsed.response
          if (!isPlainObject(parsed.body)) return json({ code: "invalid", message: "request body must be an object" }, 400)
          const mode = parsed.body.mode === undefined ? "replace" : parsed.body.mode
          if (mode !== "replace" && mode !== "patch") {
            return json({ code: "invalid", message: "mode must be 'replace' or 'patch'" }, 400)
          }
          if (!Object.hasOwn(parsed.body, "state")) {
            return json({ code: "invalid", message: "state is required" }, 400)
          }
          const expectedStateVersion = parsed.body.expectedStateVersion
          if (
            expectedStateVersion !== undefined &&
            (typeof expectedStateVersion !== "number" || !Number.isInteger(expectedStateVersion) || expectedStateVersion < 0)
          ) {
            return json({ code: "invalid", message: "expectedStateVersion must be a non-negative integer" }, 400)
          }
          const updated = artifacts.updateState(
            {
              artifactId,
              mode,
              state: parsed.body.state,
              ...(expectedStateVersion === undefined ? {} : { expectedStateVersion }),
            },
            { rateLimitKey: `${auth.identity.principal}:${artifactId}` },
          )
          return json(updated)
        }

        // POST /v1/web/artifacts/:id/events
        if (parts.length === 2 && parts[1] === "events") {
          if (request.method !== "POST") return new Response("method not allowed", { status: 405 })
          const parsed = await readBoundedJson(request, ARTIFACT_CONTROL_BODY_BYTES)
          if (!parsed.ok) return parsed.response
          if (!isPlainObject(parsed.body)) return json({ code: "invalid", message: "request body must be an object" }, 400)
          if (
            typeof parsed.body.sessionId !== "string" ||
            typeof parsed.body.submissionId !== "string" ||
            typeof parsed.body.eventType !== "string" ||
            typeof parsed.body.summary !== "string"
          ) {
            return json({ code: "invalid", message: "sessionId, submissionId, eventType, and summary are required strings" }, 400)
          }
          const notified = await artifacts.emitEvent({
            sessionId: parsed.body.sessionId,
            artifactId,
            submissionId: parsed.body.submissionId,
            eventType: parsed.body.eventType,
            summary: parsed.body.summary,
            payload: parsed.body.payload === undefined ? null : parsed.body.payload,
          })
          return json(notified)
        }

        // GET/HEAD /v1/web/artifacts/:id/revisions/:rev/bundle.js
        if (parts.length === 4 && parts[1] === "revisions" && parts[3] === "bundle.js") {
          if (request.method !== "GET" && request.method !== "HEAD") {
            return new Response("method not allowed", { status: 405 })
          }
          const rev = Number(parts[2])
          if (!Number.isInteger(rev) || rev < 1 || String(rev) !== parts[2]) {
            return json({ code: "invalid", message: "revision must be a positive integer" }, 400)
          }
          const lookup = artifacts.bundleBytes(artifactId, rev)
          if (lookup.status !== "ok") {
            return json({ code: "not_found", message: lookup.message }, 404)
          }
          return new Response(request.method === "HEAD" ? null : lookup.bytes, {
            status: 200,
            headers: {
              "content-type": lookup.mediaType,
              "x-content-type-options": "nosniff",
              "cache-control": "no-store",
              "content-disposition": `attachment; filename="${safeDispositionName(artifactId, rev)}"`,
              "content-security-policy": "default-src 'none'; sandbox",
              "referrer-policy": "no-referrer",
            },
          })
        }

        return json({ code: "not_found", message: "unknown artifact endpoint" }, 404)
      }

      // /v1/web/sessions/:sessionId/...
      if (pathname.startsWith(`${WEB_SESSIONS_PATH}/`)) {
        const parts = pathname.slice(WEB_SESSIONS_PATH.length + 1).split("/")
        const sessionId = parts[0] === undefined ? null : decodeSegment(parts[0])
        if (sessionId === null) return json({ code: "invalid", message: "invalid session id" }, 400)

        // GET/PUT /v1/web/sessions/:sessionId/window
        if (parts.length === 2 && parts[1] === "window") {
          if (request.method === "GET") {
            return json({ window: artifacts.getWindow(sessionId) })
          }
          if (request.method === "PUT") {
            const parsed = await readBoundedJson(request, ARTIFACT_CONTROL_BODY_BYTES)
            if (!parsed.ok) return parsed.response
            if (!isPlainObject(parsed.body) || typeof parsed.body.isOpen !== "boolean") {
              return json({ code: "invalid", message: "isOpen boolean is required" }, 400)
            }
            const activeTarget =
              parsed.body.activeTarget === undefined || parsed.body.activeTarget === null
                ? null
                : (parsed.body.activeTarget as SessionWindowTarget)
            const window = await artifacts.setWindow(sessionId, parsed.body.isOpen, activeTarget, {
              bearerToken: auth.token,
            })
            return json({ window })
          }
          return new Response("method not allowed", { status: 405 })
        }

        // POST/DELETE /v1/web/sessions/:sessionId/artifacts/:id/link
        if (parts.length === 4 && parts[1] === "artifacts" && parts[3] === "link") {
          const artifactId = parts[2] === undefined ? null : decodeSegment(parts[2])
          if (artifactId === null) return json({ code: "invalid", message: "invalid artifact id" }, 400)
          if (request.method === "POST") {
            return json(artifacts.link(sessionId, artifactId))
          }
          if (request.method === "DELETE") {
            return json(artifacts.unlink(sessionId, artifactId))
          }
          return new Response("method not allowed", { status: 405 })
        }
      }

      return json({ code: "not_found", message: "unknown web endpoint" }, 404)
    } catch (error) {
      return artifactErrorResponse(error)
    }
  }

  private async handleChessHttp(request: Request, url: URL): Promise<Response> {
    const auth = await this.authenticateHttp(request)
    if (!auth.ok) return auth.response

    const pathname = url.pathname
    // Authenticated Chess assets & catalog
    if (pathname === WEB_CHESS_ASSETS_PATH || pathname.startsWith(`${WEB_CHESS_ASSETS_PATH}/`)) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("method not allowed", { status: 405 })
      }
      const span = startChessSpan("ashe_agent.chess.operation", { "ashe_agent.chess.operation": "asset_read" })
      const assets = this.options.chessAssets
      if (assets === undefined) {
        endChessSpan(span, { "ashe_agent.chess.outcome": "unavailable" }, "client_tool_unavailable")
        return json({ code: "unavailable", message: "chess assets are not configured" }, 503)
      }
      const sub = pathname.slice(WEB_CHESS_ASSETS_PATH.length + 1)
      if (sub === "catalog.json" || sub === "") {
        endChessSpan(span, { "ashe_agent.chess.outcome": "ok" })
        return new Response(request.method === "HEAD" ? null : JSON.stringify(assets.getCatalog()), {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'; sandbox",
            "referrer-policy": "no-referrer",
          },
        })
      }
      const segments = sub.split("/")
      const decodedSegments: Array<string> = []
      for (const seg of segments) {
        const decoded = decodeSegment(seg)
        if (decoded === null || decoded.includes("/") || decoded.includes("\\")) {
          endChessSpan(span, { "ashe_agent.chess.outcome": "not_found" }, "chess_not_found")
          return json({ code: "not_found", message: "asset not found" }, 404)
        }
        decodedSegments.push(decoded)
      }
      const asset = assets.readAsset(decodedSegments.join("/"))
      if (asset === null) {
        endChessSpan(span, { "ashe_agent.chess.outcome": "not_found" }, "chess_not_found")
        return json({ code: "not_found", message: "asset not found" }, 404)
      }
      endChessSpan(span, { "ashe_agent.chess.outcome": "ok" })
      return new Response(request.method === "HEAD" ? null : asset.bytes, {
        status: 200,
        headers: {
          "content-type": asset.contentType,
          "cache-control": "private, max-age=3600",
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'; sandbox",
          "referrer-policy": "no-referrer",
        },
      })
    }

    const chess = this.options.chess
    if (chess === undefined) {
      return json({ code: "unavailable", message: "chess service is not configured" }, 503)
    }

    try {
      // GET/POST /v1/web/chess/games
      if (pathname === `${WEB_CHESS_PATH}/games`) {
        if (request.method === "GET") {
          const sessionId = url.searchParams.get("sessionId")
          const rawLimit = url.searchParams.get("limit")
          const limit = rawLimit !== null && /^\d+$/.test(rawLimit) ? Number(rawLimit) : undefined
          return json({
            games: chess.listGames({
              ...(sessionId === null ? {} : { sessionId }),
              ...(limit === undefined ? {} : { limit }),
            }),
          })
        }
        if (request.method === "POST") {
          const parsed = await readBoundedJson(request, 128 * 1024)
          if (!parsed.ok) return parsed.response
          if (!isPlainObject(parsed.body) || !isPlainObject(parsed.body.seats)) {
            return json({ code: "invalid", message: "seats object is required" }, 400)
          }
          const game = await chess.createGame({
            seats: parsed.body.seats as ChessSeats,
            ...(typeof parsed.body.title === "string" ? { title: parsed.body.title } : {}),
            ...(typeof parsed.body.sessionId === "string" || parsed.body.sessionId === null
              ? { sessionId: parsed.body.sessionId }
              : {}),
            ...(typeof parsed.body.fen === "string" ? { fen: parsed.body.fen } : {}),
            ...(typeof parsed.body.pgn === "string" ? { pgn: parsed.body.pgn } : {}),
            ...(typeof parsed.body.autoBudget === "number" ? { autoBudget: parsed.body.autoBudget } : {}),
            ...(typeof parsed.body.open === "boolean" ? { open: parsed.body.open } : {}),
          })
          return json({ game }, 201)
        }
        return new Response("method not allowed", { status: 405 })
      }

      // GET /v1/web/chess/history
      if (pathname === `${WEB_CHESS_PATH}/history`) {
        if (request.method !== "GET") return new Response("method not allowed", { status: 405 })
        const sessionId = url.searchParams.get("sessionId")
        const mode = url.searchParams.get("mode") as ChessGameMode | null
        const status = url.searchParams.get("status") as ChessGameStatus | null
        const opening = url.searchParams.get("opening")
        const includePgn = url.searchParams.get("includePgn") === "true"
        const rawLimit = url.searchParams.get("limit")
        const limit = rawLimit !== null && /^\d+$/.test(rawLimit) ? Number(rawLimit) : undefined
        return json(
          await chess.history({
            ...(sessionId === null ? {} : { sessionId }),
            ...(mode === null ? {} : { mode }),
            ...(status === null ? {} : { status }),
            ...(opening === null ? {} : { opening }),
            includePgn,
            ...(limit === undefined ? {} : { limit }),
          }),
        )
      }

      // POST /v1/web/chess/analyze
      if (pathname === `${WEB_CHESS_PATH}/analyze`) {
        if (request.method !== "POST") return new Response("method not allowed", { status: 405 })
        const parsed = await readBoundedJson(request, ARTIFACT_CONTROL_BODY_BYTES)
        if (!parsed.ok) return parsed.response
        if (!isPlainObject(parsed.body)) return json({ code: "invalid", message: "request body must be an object" }, 400)
        const analysis = await chess.analyze({
          ...(typeof parsed.body.gameId === "string" ? { gameId: parsed.body.gameId } : {}),
          ...(typeof parsed.body.ply === "number" ? { ply: parsed.body.ply } : {}),
          ...(typeof parsed.body.fen === "string" ? { fen: parsed.body.fen } : {}),
          ...(typeof parsed.body.depth === "number" ? { depth: parsed.body.depth } : {}),
          ...(typeof parsed.body.moveTimeMs === "number" ? { moveTimeMs: parsed.body.moveTimeMs } : {}),
          ...(typeof parsed.body.multiPv === "number" ? { multiPv: parsed.body.multiPv } : {}),
          ...(typeof parsed.body.recordEval === "boolean" ? { recordEval: parsed.body.recordEval } : {}),
          signal: request.signal,
        })
        return json({ analysis })
      }

      // /v1/web/chess/games/:id/...
      if (pathname.startsWith(`${WEB_CHESS_PATH}/games/`)) {
        const parts = pathname.slice(`${WEB_CHESS_PATH}/games/`.length).split("/")
        const gameId = parts[0] === undefined ? null : decodeSegment(parts[0])
        if (gameId === null) return json({ code: "invalid", message: "invalid game id" }, 400)

        if (parts.length === 1) {
          if (request.method === "GET") return json({ game: chess.getGame(gameId) })
          return new Response("method not allowed", { status: 405 })
        }

        const action = parts[1]
        if (parts.length === 2 && action === "export") {
          if (request.method !== "GET") return new Response("method not allowed", { status: 405 })
          const game = chess.getGame(gameId)
          return json({ fen: game.currentFen, pgn: game.pgn, opening: game.opening, eco: game.eco })
        }

        if (parts.length === 2 && request.method === "POST") {
          const parsed = await readBoundedJson(request, 128 * 1024)
          if (!parsed.ok) return parsed.response
          const body = isPlainObject(parsed.body) ? parsed.body : {}

          switch (action) {
            case "moves": {
              if (typeof body.move !== "string") {
                return json({ code: "invalid", message: "move string is required" }, 400)
              }
              return json(await chess.playMove({ gameId, move: body.move, actorKind: "human" }))
            }
            case "resign": {
              const side = body.side === "white" || body.side === "black" ? (body.side as ChessSide) : undefined
              return json({ game: await chess.resign(gameId, side) })
            }
            case "draw":
              return json({ game: await chess.draw(gameId) })
            case "takeback": {
              const plies = typeof body.plies === "number" ? body.plies : undefined
              return json({ game: await chess.takeback(gameId, plies) })
            }
            case "analyze": {
              const analysis = await chess.analyze({
                gameId,
                ...(typeof body.ply === "number" ? { ply: body.ply } : {}),
                ...(typeof body.depth === "number" ? { depth: body.depth } : {}),
                ...(typeof body.moveTimeMs === "number" ? { moveTimeMs: body.moveTimeMs } : {}),
                ...(typeof body.multiPv === "number" ? { multiPv: body.multiPv } : {}),
                ...(typeof body.recordEval === "boolean" ? { recordEval: body.recordEval } : {}),
                signal: request.signal,
              })
              return json({ analysis })
            }
            case "hint": {
              const analysis = await chess.hint(gameId, {
                ...(typeof body.depth === "number" ? { depth: body.depth } : {}),
                ...(typeof body.moveTimeMs === "number" ? { moveTimeMs: body.moveTimeMs } : {}),
                signal: request.signal,
              })
              return json({ analysis })
            }
            case "annotate": {
              if (typeof body.ply !== "number" || typeof body.comment !== "string") {
                return json({ code: "invalid", message: "ply and comment are required" }, 400)
              }
              const annotation = await chess.annotate({
                gameId,
                ply: body.ply,
                authorKind: "human",
                comment: body.comment,
                ...(typeof body.glyph === "string" ? { glyph: body.glyph as ChessGlyph } : {}),
                ...(Array.isArray(body.arrows) ? { arrows: body.arrows as ReadonlyArray<ChessArrow> } : {}),
                ...(Array.isArray(body.highlights)
                  ? { highlights: body.highlights as ReadonlyArray<ChessHighlight> }
                  : {}),
                ...(typeof body.classification === "string"
                  ? { classification: body.classification as ChessMoveClassification }
                  : {}),
                ...(typeof body.evalCp === "number" ? { evalCp: body.evalCp } : {}),
                ...(typeof body.evalMate === "number" ? { evalMate: body.evalMate } : {}),
                ...(typeof body.bestMoveUci === "string" ? { bestMoveUci: body.bestMoveUci } : {}),
              })
              return json({ annotation }, 201)
            }
            case "import-fen": {
              if (typeof body.fen !== "string") return json({ code: "invalid", message: "fen is required" }, 400)
              return json({ game: await chess.importFen(gameId, body.fen) })
            }
            case "import-pgn": {
              if (typeof body.pgn !== "string") return json({ code: "invalid", message: "pgn is required" }, 400)
              return json({ game: await chess.importPgn(gameId, body.pgn) })
            }
            case "pause":
              return json({ game: await chess.pause(gameId) })
            case "resume":
              return json({
                game: await chess.resume(gameId, {
                  ...(typeof body.resetBudget === "boolean" ? { resetBudget: body.resetBudget } : {}),
                  ...(typeof body.autoBudget === "number" ? { autoBudget: body.autoBudget } : {}),
                }),
              })
            case "step":
              return json({ game: await chess.step(gameId) })
            case "ask-coach": {
              if (typeof body.sessionId !== "string" || body.sessionId.trim() === "") {
                return json({ code: "invalid", message: "sessionId is required" }, 400)
              }
              return json(
                await chess.askCoach({
                  gameId,
                  sessionId: body.sessionId,
                  ...(typeof body.message === "string" ? { message: body.message } : {}),
                  ...(typeof body.ply === "number" ? { ply: body.ply } : {}),
                }),
              )
            }
            case "snapshot": {
              if (typeof body.sessionId !== "string" || body.sessionId.trim() === "") {
                return json({ code: "invalid", message: "sessionId is required" }, 400)
              }
              return json(
                await chess.renderSnapshot(body.sessionId, {
                  gameId,
                  ...(typeof body.ply === "number" ? { ply: body.ply } : {}),
                  ...(body.orientation === "white" || body.orientation === "black"
                    ? { orientation: body.orientation as ChessSide }
                    : {}),
                  ...(typeof body.boardTheme === "string" ? { boardTheme: body.boardTheme } : {}),
                  ...(typeof body.pieceTheme === "string" ? { pieceTheme: body.pieceTheme } : {}),
                  ...(Array.isArray(body.arrows) ? { arrows: body.arrows as ReadonlyArray<ChessArrow> } : {}),
                  ...(Array.isArray(body.highlights)
                    ? { highlights: body.highlights as ReadonlyArray<ChessHighlight> }
                    : {}),
                  ...(body.badge !== undefined && body.badge !== null
                    ? { badge: body.badge as { readonly square: string; readonly glyph: ChessGlyph } }
                    : {}),
                  ...(typeof body.showEvalBar === "boolean" ? { showEvalBar: body.showEvalBar } : {}),
                  ...(typeof body.showCoords === "boolean" ? { showCoords: body.showCoords } : {}),
                  ...(typeof body.alt === "string" ? { alt: body.alt } : {}),
                  signal: request.signal,
                }),
              )
            }
            default:
              return json({ code: "not_found", message: "unknown chess game endpoint" }, 404)
          }
        }
      }

      return json({ code: "not_found", message: "unknown chess endpoint" }, 404)
    } catch (error) {
      return chessErrorResponse(error)
    }
  }

  private staticAsset(pathname: string, root: string | null): Response {
    if (root === null) return new Response("the web application is not built", { status: 503 })
    const shell = isSpaRoute(pathname)
    const relative = shell ? "/index.html" : pathname
    let decoded: string
    try {
      decoded = decodeURIComponent(relative)
    } catch {
      return new Response("not found", { status: 404 })
    }
    if (decoded === "/chess-assets" || decoded.startsWith("/chess-assets/")) {
      return new Response("not found", { status: 404 })
    }
    const path = resolve(join(root, `.${decoded}`))
    if (!path.startsWith(`${root}${sep}`) || !existsSync(path) || !statSync(path).isFile()) return new Response("not found", { status: 404 })
    if (path === join(root, "chess-assets") || path.startsWith(`${join(root, "chess-assets")}${sep}`)) {
      return new Response("not found", { status: 404 })
    }
    const type = contentTypes[extname(path).toLowerCase()]
    if (type === undefined) return new Response("not found", { status: 404 })
    const cache =
      shell || pathname === "/index.html" || !pathname.startsWith("/assets/") || !hashed(pathname)
        ? "no-cache"
        : "public, max-age=31536000, immutable"
    return new Response(readFileSync(path), { headers: { "content-type": type, "cache-control": cache, ...securityHeaders } })
  }

  private async identity(request: Request): Promise<Response> {
    if (!originAllowed(request.headers.get("origin"), this.options.origins)) return new Response("forbidden", { status: 403 })
    const token = bearer(request)
    if (token === null) return json({ code: "unauthenticated" }, 401)
    try {
      const identity = await validateCredential(this.options.harnessUrl, token, this.options.now)
      this.options.store.bind(identity.harnessId, this.options.now())
      return json({ protocolVersion: WEB_PROTOCOL_VERSION, ...identity })
    } catch (error) {
      return json({ code: error instanceof AuthenticationError ? error.code : "unauthenticated" }, 401)
    }
  }

  private async diagnostics(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405 })
    if (!originAllowed(request.headers.get("origin"), this.options.origins)) return new Response("forbidden", { status: 403 })
    const token = bearer(request)
    if (token === null) return json({ code: "unauthenticated" }, 401)
    let identity: WebIdentity
    try {
      identity = await validateCredential(this.options.harnessUrl, token, this.options.now)
      this.options.store.bind(identity.harnessId, this.options.now())
    } catch {
      return json({ code: "unauthenticated" }, 401)
    }
    const length = Number(request.headers.get("content-length") ?? "0")
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_MESSAGE_BYTES) return json({ code: "too_large" }, 413)
    const now = this.options.now()
    const entry = this.intake.get(identity.principal)
    const window = entry === undefined || entry.resetAt <= now ? { count: 0, resetAt: now + 60_000 } : entry
    if (window.count >= 20) return json({ code: "rate_limited" }, 429)
    window.count++
    this.intake.set(identity.principal, window)
    let body: unknown
    try {
      const text = await readBoundedBody(request, MAX_MESSAGE_BYTES)
      if (text === null) return json({ code: "too_large" }, 413)
      body = JSON.parse(text)
    } catch {
      return json({ code: "invalid" }, 400)
    }
    try {
      exportDiagnostics(parseDiagnostics(body))
      return new Response(null, { status: 202, headers: { "cache-control": "no-store", ...securityHeaders } })
    } catch (error) {
      return json({ code: "invalid", message: error instanceof DiagnosticError ? error.message : "invalid diagnostics" }, 400)
    }
  }

  private async message(socket: ServerWebSocket<WebStateSocketData>, raw: string | Buffer) {
    if (typeof raw !== "string" || Buffer.byteLength(raw) > MAX_MESSAGE_BYTES) {
      socket.close(4003, "message too large")
      return
    }
    let message: WebClientMessage
    try {
      message = JSON.parse(raw) as WebClientMessage
    } catch {
      socket.close(4003, "malformed message")
      return
    }
    if (message === null || typeof message !== "object" || typeof message.type !== "string") {
      socket.close(4003, "malformed message")
      return
    }
    if (message.type === "web.authenticate") return this.authenticate(socket, message.token, message.protocolVersion)
    if (socket.data.identity === null || socket.data.token === null) {
      this.send(socket, { type: "web.error", code: "unauthenticated", message: "authenticate first" })
      return
    }
    let current: WebIdentity
    try {
      current = await this.currentIdentity(
        socket,
        message.type !== "web.ping" &&
          message.type !== "web.artifact.mount" &&
          message.type !== "web.artifact.unmount" &&
          message.type !== "web.artifact.command.result",
      )
    } catch {
      if (socket.readyState === WebSocket.OPEN) socket.close(4001, "credential is no longer authorized")
      return
    }
    if (message.type === "web.ping") {
      this.send(socket, { type: "web.update", revision: this.options.store.revision(), changed: [] })
      return
    }
    if (message.type === "web.snapshot") {
      this.send(socket, this.options.store.snapshot(current.principal, current.harnessId))
      return
    }
    if (message.type === "web.artifact.mount") {
      if (
        typeof message.sessionId !== "string" ||
        message.sessionId.trim() === "" ||
        typeof message.artifactId !== "string" ||
        message.artifactId.trim() === ""
      ) {
        this.send(socket, { type: "web.error", code: "invalid", message: "invalid artifact mount message" })
        return
      }
      socket.data.mounts.set(mountKeyFor(message.sessionId, message.artifactId), ++this.mountCounter)
      return
    }
    if (message.type === "web.artifact.unmount") {
      if (typeof message.sessionId !== "string" || typeof message.artifactId !== "string") {
        this.send(socket, { type: "web.error", code: "invalid", message: "invalid artifact unmount message" })
        return
      }
      const key = mountKeyFor(message.sessionId, message.artifactId)
      socket.data.mounts.delete(key)
      this.failPendingCommandsForMount(socket, key)
      return
    }
    if (message.type === "web.artifact.command.result") {
      if (typeof message.requestId !== "string" || message.requestId === "") {
        this.send(socket, { type: "web.error", code: "invalid", message: "invalid artifact command result" })
        return
      }
      const pending = this.pendingArtifactCommands.get(message.requestId)
      if (pending === undefined || pending.socket !== socket) return
      const parsedResult = parseArtifactCommandResult(message.result)
      if (parsedResult === null) {
        this.settlePendingCommand(message.requestId, {
          ok: false,
          code: "command_failed",
          message: "browser client returned a malformed artifact command result",
        })
        return
      }
      this.settlePendingCommand(message.requestId, parsedResult)
      return
    }
    if (message.type === "web.operation") {
      try {
        const receipt = this.options.store.operation(current.principal, message.operationId)
        this.send(
          socket,
          receipt ?? {
            type: "web.receipt",
            operationId: message.operationId,
            outcome: "uncertain",
            revision: this.options.store.revision(),
            changed: [],
          },
        )
      } catch (error) {
        this.send(socket, { type: "web.error", code: "unauthorized", message: error instanceof Error ? error.message : "operation lookup failed" })
      }
      return
    }
    if (message.type !== "web.command" || !validCommand(message.command)) {
      this.send(socket, { type: "web.error", code: "invalid", message: "invalid web command" })
      return
    }
    try {
      const result = this.options.store.apply(current.principal, message.command, this.options.now())
      this.send(socket, result.receipt)
      const others: WebServerMessage = { type: "web.update", revision: result.revision, changed: result.changed }
      for (const peer of this.sockets) {
        if (peer !== socket && peer.data.identity !== null) this.send(peer, others)
      }
    } catch (error) {
      this.send(socket, {
        type: "web.error",
        code: error instanceof WebStoreError ? error.code : "internal",
        message: error instanceof Error ? error.message : "web command failed",
      })
    }
  }

  private async authenticate(socket: ServerWebSocket<WebStateSocketData>, token: string, version: number) {
    if (version !== WEB_PROTOCOL_VERSION) {
      this.send(socket, { type: "web.error", code: "unsupported_version", message: "reload the web application" })
      if (socket.readyState === WebSocket.OPEN) socket.close(4004, "protocol version mismatch")
      return
    }
    try {
      const identity = await validateCredential(this.options.harnessUrl, token, this.options.now)
      this.options.store.bind(identity.harnessId, this.options.now())
      if (socket.data.identity !== null && (socket.data.identity.principal !== identity.principal || socket.data.identity.harnessId !== identity.harnessId)) {
        if (socket.readyState === WebSocket.OPEN) socket.close(4003, "credential authority changed")
        return
      }
      if (socket.data.deadline !== null) clearTimeout(socket.data.deadline)
      socket.data.deadline = null
      socket.data.identity = identity
      socket.data.token = token
      socket.data.validatedAt = this.options.now()
      this.send(socket, this.options.store.snapshot(identity.principal, identity.harnessId))
    } catch (error) {
      this.send(socket, {
        type: "web.error",
        code: error instanceof WebStoreError ? error.code : error instanceof AuthenticationError ? error.code : "unauthenticated",
        message: error instanceof Error ? error.message : "authentication failed",
      })
    }
  }

  private async currentIdentity(socket: ServerWebSocket<WebStateSocketData>, force = false): Promise<WebIdentity> {
    const cached = socket.data.identity
    if (cached === null || socket.data.token === null) throw new AuthenticationError("unauthenticated", "not authenticated")
    const now = this.options.now()
    if (cached.credentialExpiresAt !== null && cached.credentialExpiresAt <= now) {
      throw new AuthenticationError("expired", "credential expired")
    }
    if (!force && now - socket.data.validatedAt < VALIDATION_TTL_MS) return cached
    const identity = await validateCredential(this.options.harnessUrl, socket.data.token, this.options.now)
    this.options.store.bind(identity.harnessId, this.options.now())
    if (identity.principal !== cached.principal || identity.harnessId !== cached.harnessId) {
      throw new AuthenticationError("binding", "credential authority changed")
    }
    socket.data.identity = identity
    socket.data.validatedAt = this.options.now()
    return identity
  }

  private async revalidateSockets() {
    for (const socket of this.sockets) {
      if (socket.data.identity === null || socket.data.token === null || socket.readyState !== WebSocket.OPEN) continue
      try {
        await this.currentIdentity(socket, true)
      } catch {
        this.send(socket, { type: "web.error", code: "unauthenticated", message: "sign in again" })
        if (socket.readyState === WebSocket.OPEN) socket.close(4001, "credential is no longer authorized")
      }
    }
  }
}

const validCommand = (command: WebCommand): boolean => {
  if (command === null || typeof command !== "object") return false
  if (typeof command.operationId !== "string" || command.operationId.length === 0) return false
  switch (command.kind) {
    case "organization.set":
      return typeof command.sessionId === "string" && typeof command.patch === "object" && command.patch !== null && Object.entries(command.patch).every(([key, value]) =>
        key === "pinned" || key === "filed" || key === "optedOut" ? typeof value === "boolean" : key === "snoozedUntil" ? value === null || Number.isInteger(value) : false,
      )
    case "read.set":
      return typeof command.sessionId === "string" && typeof command.unread === "boolean" && (command.generation === undefined || Number.isInteger(command.generation))
    case "file.manual":
      return typeof command.sessionId === "string" && Number.isInteger(command.observedCursor) && Number.isInteger(command.observedRevision)
    case "undo":
      return typeof command.undoOf === "string" && command.undoOf.length > 0
    default:
      return false
  }
}
