import type { ServerWebSocket } from "bun"
import { httpOrigin, originAllowed } from "./auth.ts"

export const HARNESS_WS_PATH = "/v1/ws"

export const DEFAULT_MAX_PREOPEN_FRAMES = 64
export const DEFAULT_MAX_PREOPEN_BYTES = 1024 * 1024
export const MAX_WS_CLOSE_REASON_BYTES = 123

const HARNESS_HTTP_PREFIXES = ["/v1/auth/", "/v1/content/", "/v1/uploads/", "/v1/artifacts/"] as const

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
])

const FORWARDED_REQUEST_HEADERS = [
  "authorization",
  "origin",
  "accept",
  "content-type",
  "access-control-request-method",
  "access-control-request-headers",
  "if-none-match",
  "if-modified-since",
  "range",
] as const

const SENDABLE_STANDARD_CLOSE_CODES = new Set([
  1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014,
])

export interface ProxyLimits {
  readonly maxPreOpenFrames?: number
  readonly maxPreOpenBytes?: number
}

/** Whether `pathname` belongs to the Harness HTTP routes proxied by `web/backend`. */
export const isHarnessHttpProxyPath = (pathname: string): boolean =>
  HARNESS_HTTP_PREFIXES.some((prefix) => pathname.startsWith(prefix))

/** Whether `origin` is permitted on a proxied Harness endpoint (absent Origin is allowed for non-browser clients). */
export const proxyOriginAllowed = (origin: string | null, allowed: ReadonlyArray<string>): boolean =>
  origin === null || originAllowed(origin, allowed)

/** Builds the upstream Harness HTTP URL preserving pathname and query string. */
export const harnessHttpTargetUrl = (harnessUrl: string, requestUrl: string): URL => {
  const incoming = new URL(requestUrl)
  const target = new URL(incoming.pathname, httpOrigin(harnessUrl))
  target.search = incoming.search
  return target
}

/** Copies the safe subset of incoming request headers for upstream Harness HTTP forwarding. */
export const filterRequestHeaders = (incoming: Headers): Headers => {
  const forwarded = new Headers()
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = incoming.get(name)
    if (value !== null) forwarded.set(name, value)
  }
  return forwarded
}

/** Copies upstream response headers while stripping RFC 9110 hop-by-hop headers. */
export const filterResponseHeaders = (upstream: Headers): Headers => {
  const connectionTokens = new Set(
    (upstream.get("connection") ?? "")
      .split(",")
      .map((token) => token.trim().toLowerCase())
      .filter((token) => token.length > 0),
  )
  const out = new Headers()
  upstream.forEach((value, name) => {
    const lower = name.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) return
    out.append(name, value)
  })
  return out
}

/** Maps non-sendable RFC 6455 reserved close codes (1005, 1006, 1015, etc.) to `1011`. */
export const sanitizeWsCloseCode = (code: number | undefined): number => {
  if (code === undefined || !Number.isInteger(code)) return 1011
  if (SENDABLE_STANDARD_CLOSE_CODES.has(code)) return code
  if (code >= 3000 && code <= 4999) return code
  return 1011
}

/** Clamps a WebSocket close reason to at most 123 UTF-8 bytes on a valid code-point boundary. */
export const clampWsCloseReason = (reason: string | undefined): string => {
  if (reason === undefined || reason.length === 0) return ""
  const encoder = new TextEncoder()
  if (encoder.encode(reason).byteLength <= MAX_WS_CLOSE_REASON_BYTES) return reason
  let out = ""
  let used = 0
  for (const ch of reason) {
    const size = encoder.encode(ch).byteLength
    if (used + size > MAX_WS_CLOSE_REASON_BYTES) break
    out += ch
    used += size
  }
  return out
}

/** Proxies a Harness HTTP request to `httpOrigin(harnessUrl)` with origin checks and manual redirects. */
export const proxyHarnessHttpRequest = async (
  request: Request,
  harnessUrl: string,
  allowedOrigins: ReadonlyArray<string>,
): Promise<Response> => {
  if (!proxyOriginAllowed(request.headers.get("origin"), allowedOrigins)) {
    return new Response("forbidden", {
      status: 403,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    })
  }
  const target = harnessHttpTargetUrl(harnessUrl, request.url)
  const headers = filterRequestHeaders(request.headers)
  const method = request.method.toUpperCase()
  const hasBody = method !== "GET" && method !== "HEAD" && method !== "OPTIONS" && request.body !== null
  let upstream: Response
  try {
    upstream = await fetch(target, {
      method,
      headers,
      body: hasBody ? request.body : undefined,
      redirect: "manual",
    })
  } catch {
    return new Response("bad gateway", {
      status: 502,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    })
  }
  return new Response(method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: filterResponseHeaders(upstream.headers),
  })
}

type QueuedFrame = string | Uint8Array

/** Bidirectional WebSocket relay between one Web Client and the loopback Harness `/v1/ws`. */
export class HarnessWebSocketRelay {
  private readonly maxPreOpenFrames: number
  private readonly maxPreOpenBytes: number
  private readonly queue: Array<QueuedFrame> = []
  private queuedBytes = 0
  private upstream: WebSocket | null = null
  private closed = false

  constructor(
    private readonly client: ServerWebSocket<unknown>,
    private readonly harnessUrl: string,
    private readonly origin: string | null,
    limits?: ProxyLimits,
  ) {
    this.maxPreOpenFrames = limits?.maxPreOpenFrames ?? DEFAULT_MAX_PREOPEN_FRAMES
    this.maxPreOpenBytes = limits?.maxPreOpenBytes ?? DEFAULT_MAX_PREOPEN_BYTES
  }

  start() {
    let upstream: WebSocket
    try {
      upstream = this.origin === null
        ? new WebSocket(this.harnessUrl)
        : new WebSocket(this.harnessUrl, { headers: { origin: this.origin } } as never)
    } catch {
      this.closeBoth(1011, "upstream unavailable")
      return
    }
    upstream.binaryType = "arraybuffer"
    this.upstream = upstream

    upstream.onopen = () => {
      if (this.closed) {
        this.closeUpstream(1000, "")
        return
      }
      while (this.queue.length > 0 && !this.closed && upstream.readyState === WebSocket.OPEN) {
        const frame = this.queue.shift()!
        try {
          upstream.send(frame)
        } catch {
          this.closeBoth(1011, "upstream relay failed")
          return
        }
      }
      this.queuedBytes = 0
    }

    upstream.onmessage = (event) => {
      if (this.closed || this.client.readyState !== WebSocket.OPEN) return
      try {
        if (typeof event.data === "string") {
          this.client.send(event.data)
        } else if (event.data instanceof ArrayBuffer) {
          this.client.send(new Uint8Array(event.data))
        } else if (ArrayBuffer.isView(event.data)) {
          this.client.send(new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength))
        }
      } catch {
        this.closeBoth(1011, "client relay failed")
      }
    }

    upstream.onerror = () => {
      if (this.closed) return
      this.closeBoth(1011, "upstream unavailable")
    }

    upstream.onclose = (event) => {
      if (this.closed) return
      this.closeClient(sanitizeWsCloseCode(event.code), clampWsCloseReason(event.reason))
    }
  }

  forwardClientMessage(raw: string | Buffer | Uint8Array) {
    if (this.closed) return
    const frame: QueuedFrame = typeof raw === "string" ? raw : new Uint8Array(raw)
    if (this.upstream !== null && this.upstream.readyState === WebSocket.OPEN && this.queue.length === 0) {
      try {
        this.upstream.send(frame)
      } catch {
        this.closeBoth(1011, "upstream relay failed")
      }
      return
    }
    const size = typeof frame === "string" ? Buffer.byteLength(frame, "utf8") : frame.byteLength
    if (this.queue.length + 1 > this.maxPreOpenFrames || this.queuedBytes + size > this.maxPreOpenBytes) {
      this.closeBoth(1008, "pre-open buffer limit exceeded")
      return
    }
    this.queue.push(frame)
    this.queuedBytes += size
  }

  handleClientClose(code?: number, reason?: string) {
    if (this.closed) return
    this.closed = true
    this.queue.length = 0
    this.queuedBytes = 0
    this.closeUpstream(sanitizeWsCloseCode(code), clampWsCloseReason(reason))
  }

  stop(code = 1001, reason = "server stopping") {
    this.closeBoth(code, reason)
  }

  private closeClient(code: number, reason: string) {
    this.closed = true
    this.queue.length = 0
    this.queuedBytes = 0
    try {
      if (this.client.readyState === WebSocket.OPEN) this.client.close(code, reason)
    } catch {}
  }

  private closeUpstream(code: number, reason: string) {
    const upstream = this.upstream
    this.upstream = null
    if (upstream === null) return
    try {
      if (upstream.readyState === WebSocket.CONNECTING || upstream.readyState === WebSocket.OPEN) {
        upstream.close(code, reason)
      }
    } catch {
      try {
        upstream.close()
      } catch {}
    }
  }

  private closeBoth(code: number, reason: string) {
    if (this.closed) return
    this.closed = true
    this.queue.length = 0
    this.queuedBytes = 0
    const safeCode = sanitizeWsCloseCode(code)
    const safeReason = clampWsCloseReason(reason)
    try {
      if (this.client.readyState === WebSocket.OPEN) this.client.close(safeCode, safeReason)
    } catch {}
    this.closeUpstream(safeCode, safeReason)
  }
}
