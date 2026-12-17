import { timingSafeEqual } from "node:crypto"
import { chmodSync, mkdirSync, unlinkSync } from "node:fs"
import { createConnection, createServer, type Server } from "node:net"
import { dirname } from "node:path"
import type { RelayRejectionCode } from "@ashe-agent/protocol"
import type { RelayClientStatus } from "../relay/client.ts"

const MAX_IPC_LINE_BYTES = 64 * 1024

export interface ConnectionStatusSnapshot {
  readonly name: string
  readonly url: string
  readonly enabled: boolean
  readonly status: RelayClientStatus | "disabled"
  readonly rejectionCode: RelayRejectionCode | "upgrade_refused" | null
  readonly activeStreams: number
  readonly activeHttp: number
  readonly reconnectAttempts: number
}

export interface DaemonStatusPayload {
  readonly pid: number
  readonly startedAt: number
  readonly uptimeMs: number
  readonly listenUrl: string
  readonly controlEndpoint: string
  readonly revision: string
  readonly profile: string
  readonly connections: ReadonlyArray<ConnectionStatusSnapshot>
}

export interface DaemonReloadResult {
  readonly connections: ReadonlyArray<ConnectionStatusSnapshot>
}

export interface DaemonStopResult {
  readonly stopping: true
}

export type ControlRpcMethod = "daemon.status" | "daemon.stop" | "daemon.connections.reload"

export interface ControlServerHandlers {
  readonly status: () => DaemonStatusPayload | Promise<DaemonStatusPayload>
  readonly stop: () => DaemonStopResult | Promise<DaemonStopResult>
  readonly reloadConnections: () => DaemonReloadResult | Promise<DaemonReloadResult>
}

export interface ControlServer {
  readonly endpoint: string
  readonly close: () => Promise<void>
}

interface RpcRequest {
  readonly id: string
  readonly method: ControlRpcMethod
  readonly token: string
}

interface RpcResponse {
  readonly id: string
  readonly ok: boolean
  readonly result?: unknown
  readonly error?: string
}

const isControlMethod = (value: unknown): value is ControlRpcMethod =>
  value === "daemon.status" || value === "daemon.stop" || value === "daemon.connections.reload"

const tokensMatch = (expected: Buffer, provided: string): boolean => {
  const actual = Buffer.from(provided, "utf8")
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

/**
 * Starts the owner-only local daemon control IPC server on `endpoint`
 * (mode `0600` Unix domain socket inside a `0700` directory on POSIX;
 * named pipe on Windows) authenticated by a per-daemon owner-only `authToken`.
 */
export const startControlServer = async (options: {
  readonly endpoint: string
  readonly authToken: string
  readonly handlers: ControlServerHandlers
  readonly platform?: NodeJS.Platform
}): Promise<ControlServer> => {
  if (options.authToken.length === 0) {
    throw new Error("control server requires a non-empty authToken")
  }
  const expectedToken = Buffer.from(options.authToken, "utf8")
  const platform = options.platform ?? process.platform
  if (platform !== "win32") {
    mkdirSync(dirname(options.endpoint), { recursive: true, mode: 0o700 })
    try {
      unlinkSync(options.endpoint)
    } catch {}
  }

  const server: Server = createServer((socket) => {
    let buffer = ""
    socket.setEncoding("utf8")
    socket.on("data", (chunk: string) => {
      buffer += chunk
      if (Buffer.byteLength(buffer, "utf8") > MAX_IPC_LINE_BYTES) {
        socket.end(`${JSON.stringify({ id: "0", ok: false, error: "request exceeds maximum size" })}\n`)
        return
      }
      let newlineIdx = buffer.indexOf("\n")
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim()
        buffer = buffer.slice(newlineIdx + 1)
        newlineIdx = buffer.indexOf("\n")
        if (line.length === 0) continue
        void (async () => {
          let id = "0"
          try {
            const parsed: unknown = JSON.parse(line)
            if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
              socket.write(`${JSON.stringify({ id, ok: false, error: "request must be a JSON object" })}\n`)
              return
            }
            const req = parsed as Record<string, unknown>
            if (typeof req.id === "string" && req.id.length > 0) id = req.id
            if (typeof req.token !== "string" || !tokensMatch(expectedToken, req.token)) {
              socket.write(`${JSON.stringify({ id, ok: false, error: "unauthorized" })}\n`)
              return
            }
            if (!isControlMethod(req.method)) {
              socket.write(`${JSON.stringify({ id, ok: false, error: `unknown method ${String(req.method)}` })}\n`)
              return
            }
            let result: unknown
            if (req.method === "daemon.status") result = await options.handlers.status()
            else if (req.method === "daemon.stop") result = await options.handlers.stop()
            else result = await options.handlers.reloadConnections()
            const response: RpcResponse = { id, ok: true, result }
            if (!socket.destroyed) socket.write(`${JSON.stringify(response)}\n`)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            if (!socket.destroyed) socket.write(`${JSON.stringify({ id, ok: false, error: message })}\n`)
          }
        })()
      }
    })
    socket.on("error", () => {})
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening)
      reject(err)
    }
    const onListening = () => {
      server.off("error", onError)
      if (platform !== "win32") {
        try {
          chmodSync(options.endpoint, 0o600)
        } catch (err) {
          reject(err)
          return
        }
      }
      resolve()
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(options.endpoint)
  })

  let closed = false
  return {
    endpoint: options.endpoint,
    close: async () => {
      if (closed) return
      closed = true
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
      if (platform !== "win32") {
        try {
          unlinkSync(options.endpoint)
        } catch {}
      }
    },
  }
}

export type ControlRpcErrorKind = "unreachable" | "rpc" | "timeout" | "protocol"

/** Typed local control IPC failure distinguishing unreachable daemon from RPC or protocol errors. */
export class ControlRpcError extends Error {
  readonly kind: ControlRpcErrorKind
  constructor(kind: ControlRpcErrorKind, message: string) {
    super(message)
    this.name = "ControlRpcError"
    this.kind = kind
  }
}

const UNREACHABLE_CODES = new Set(["ENOENT", "ECONNREFUSED", "ECONNRESET", "ENOTSOCK", "EPIPE"])

/** Invokes one authenticated RPC method over the local daemon control IPC endpoint with a bounded deadline. */
export const callControlRpc = async <T>(
  endpoint: string,
  method: ControlRpcMethod,
  token: string,
  timeoutMs = 5_000,
): Promise<T> => {
  return await new Promise<T>((resolve, reject) => {
    const socket = createConnection(endpoint)
    let settled = false
    let connected = false
    let buffer = ""
    const finish = (err: Error | null, value?: T) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (err !== null) reject(err)
      else resolve(value as T)
    }
    const timer = setTimeout(() => {
      finish(new ControlRpcError("timeout", `control IPC timed out after ${timeoutMs}ms calling ${method}`))
    }, timeoutMs)

    socket.setEncoding("utf8")
    socket.once("connect", () => {
      connected = true
      const request: RpcRequest = { id: crypto.randomUUID(), method, token }
      socket.write(`${JSON.stringify(request)}\n`)
    })
    socket.on("data", (chunk: string) => {
      buffer += chunk
      const newlineIdx = buffer.indexOf("\n")
      if (newlineIdx === -1) return
      const line = buffer.slice(0, newlineIdx).trim()
      try {
        const parsed = JSON.parse(line) as RpcResponse
        if (parsed.ok) finish(null, parsed.result as T)
        else finish(new ControlRpcError("rpc", parsed.error ?? `control IPC error on ${method}`))
      } catch {
        finish(new ControlRpcError("protocol", "control IPC returned malformed JSON"))
      }
    })
    socket.once("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code
      if (!connected && code !== undefined && UNREACHABLE_CODES.has(code)) {
        finish(new ControlRpcError("unreachable", err.message))
      } else {
        finish(new ControlRpcError("protocol", err.message))
      }
    })
    socket.once("close", () => {
      if (!settled) {
        finish(
          new ControlRpcError(
            connected ? "protocol" : "unreachable",
            `control IPC connection closed before response to ${method}`,
          ),
        )
      }
    })
  })
}
