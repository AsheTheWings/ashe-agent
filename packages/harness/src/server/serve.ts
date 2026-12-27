import { Context, Effect, Layer } from "effect"
import { ConnectionManager, type ManagedConnectionConfig } from "../remote/manager.ts"
import { sessionHandlers } from "../sessions/handlers.ts"
import { senderOwner } from "../sessions/hub-helpers.ts"
import { Sessions } from "../sessions/hub.ts"
import { Store } from "../store/database.ts"
import { startWebSocketServer, type WebSocketServer, type WebSocketServerOptions } from "./websocket.ts"

export interface ServeRemoteLimits {
  readonly maxFrameBytes: number
  readonly reconnectMaxMs: number
}

export interface ServeOptions {
  readonly hostname: string
  readonly port: number
  readonly serverRevision?: string
  readonly connections?: ReadonlyArray<ManagedConnectionConfig>
  readonly relayLimits?: ServeRemoteLimits
}

export interface ProtocolServerHandle extends WebSocketServer {
  readonly connections: ConnectionManager
}

const DEFAULT_REMOTE_LIMITS: ServeRemoteLimits = {
  maxFrameBytes: 2 * 1024 * 1024,
  reconnectMaxMs: 30_000,
}

/** The listening protocol server over the session hub, stopped when its layer is released. */
export class ProtocolServer extends Context.Service<ProtocolServer, ProtocolServerHandle>()(
  "ashe-agent/server/ProtocolServer",
) {
  static readonly layer = (options: ServeOptions) =>
    Layer.effect(
      ProtocolServer,
      Effect.gen(function* () {
        const { db } = yield* Store
        const hub = yield* Sessions
        const { handlers, onClose } = sessionHandlers(hub)
        const retainedOriginal: WebSocketServerOptions["retainedOriginal"] = (sessionId, contentId, referenceId) => {
          const content = hub.store.conversation.retainedContent(sessionId, contentId, referenceId)
          if (content === null) {
            return { status: "missing", message: `no retained content ${contentId}` }
          }
          const representation = content.representations[0]
          if (!content.available || representation === undefined) {
            return { status: "unavailable", message: `retained content ${contentId} has no representation` }
          }
          const bytes = hub.store.conversation.retainedContentBytes(sessionId, contentId, referenceId)
          if (bytes === null) {
            return { status: "unavailable", message: `retained content ${contentId} has no bytes` }
          }
          return {
            status: "ok",
            bytes,
            mediaType: representation.mediaType,
            filename: representation.filename ?? representation.representationId,
          }
        }
        const stagedUploadOriginal: WebSocketServerOptions["stagedUploadOriginal"] = (principal, uploadId) =>
          hub.attachments.stagedUploadOriginal(senderOwner(principal), uploadId, Date.now())
        const browserLiveStream: WebSocketServerOptions["browserLiveStream"] = async (sessionId, opts) => {
          const manager = hub.browserManager
          if (manager === null) {
            return new Response(JSON.stringify({ code: "not_found", message: "browser live view is not configured" }), {
              status: 404,
              headers: { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" },
            })
          }
          return manager.openLiveStream(sessionId, opts)
        }
        const browserVncSocket: WebSocketServerOptions["browserVncSocket"] = (sessionId) => {
          const manager = hub.browserManager
          if (manager === null) {
            return { ok: false, status: 404, code: "not_found", message: "browser vnc is not configured" }
          }
          return manager.openVncSocket(sessionId)
        }

        const limits = options.relayLimits ?? DEFAULT_REMOTE_LIMITS

        return yield* Effect.acquireRelease(
          Effect.promise(async () => {
            const server = startWebSocketServer({
              db,
              hostname: options.hostname,
              port: options.port,
              ...(options.serverRevision === undefined ? {} : { serverRevision: options.serverRevision }),
              handlers,
              onClose,
              retainedOriginal,
              stagedUploadOriginal,
              browserLiveStream,
              browserVncSocket,
            })
            const connections = new ConnectionManager({
              db,
              serverRevision: options.serverRevision ?? "unknown",
              handlers,
              onClose,
              retainedOriginal,
              stagedUploadOriginal,
              browserLiveStream,
              browserVncSocket,
              maxFrameBytes: limits.maxFrameBytes,
              reconnectMaxMs: limits.reconnectMaxMs,
            })
            if (options.connections !== undefined && options.connections.length > 0) {
              await connections.reconcile(options.connections)
            }
            return {
              url: server.url,
              connections,
              stop: async () => {
                await connections.stop()
                await server.stop()
              },
            } satisfies ProtocolServerHandle
          }),
          (server) => Effect.promise(() => server.stop()),
        )
      }),
    )
}

/**
 * Runs the server until interrupted: reports its URL and connection manager
 * through `onListening`, then waits, releasing the server and database on interruption.
 */
export const serveProgram = (onListening: (url: string, connections: ConnectionManager) => void) =>
  Effect.gen(function* () {
    const server = yield* ProtocolServer
    onListening(server.url, server.connections)
    return yield* Effect.never
  })
