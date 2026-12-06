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
import type { WebStore } from "./store.ts"
import { WebStoreError } from "./store.ts"
import { isSpaRoute } from "@ashe-agent/web-shared/routes"
import {
  WEB_ARTIFACT_SANDBOX_PATH,
  buildArtifactSandboxCsp,
  buildArtifactSandboxShellHtml,
  randomSandboxNonce,
  validateArtifactSandboxAllowlist,
} from "@ashe-agent/web-shared/artifact-sandbox-shell"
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
}

type HarnessProxySocketData = {
  readonly kind: "harness-proxy"
  readonly origin: string | null
  relay: HarnessWebSocketRelay | null
}

type SocketData = WebStateSocketData | HarnessProxySocketData

const AUTH_DEADLINE_MS = 10_000
const VALIDATION_TTL_MS = 5_000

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

export class WebServer {
  readonly server: ReturnType<typeof Bun.serve<SocketData>>
  private readonly sockets = new Set<ServerWebSocket<WebStateSocketData>>()
  private readonly proxySockets = new Set<ServerWebSocket<HarnessProxySocketData>>()
  private readonly intake = new Map<string, { count: number; resetAt: number }>()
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
          const data: WebStateSocketData = { kind: "web-state", identity: null, token: null, validatedAt: 0, deadline: null }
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
          const status = readMigrationStatus(this.options.store.database(), options.migrations)
          return json(
            {
              ready: status.pending.length === 0,
              database: status.pending.length === 0 ? "current" : "pending",
              protocolVersion: WEB_PROTOCOL_VERSION,
              revision: options.revision,
            },
            status.pending.length === 0 ? 200 : 503,
          )
        }
        if (url.pathname === WEB_IDENTITY_PATH) return this.identity(request)
        if (url.pathname === WEB_DIAGNOSTICS_PATH) return this.diagnostics(request)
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
    for (const socket of this.sockets) {
      if (socket.data.deadline !== null) clearTimeout(socket.data.deadline)
      socket.data.deadline = null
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
    const message: WebServerMessage = { type: "web.update", revision: this.options.store.revision(), changed: changed as never }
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
    const path = resolve(join(root, `.${decoded}`))
    if (!path.startsWith(`${root}${sep}`) || !existsSync(path) || !statSync(path).isFile()) return new Response("not found", { status: 404 })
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
      current = await this.currentIdentity(socket, message.type !== "web.ping")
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
