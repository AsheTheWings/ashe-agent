import { Context, Effect, Layer } from "effect"
import { ConnectionManager, type ManagedConnectionConfig } from "../relay/manager.ts"
import { sessionHandlers } from "../sessions/handlers.ts"
import { senderOwner } from "../sessions/hub-helpers.ts"
import { Sessions } from "../sessions/hub.ts"
import { Store } from "../store/database.ts"
import { startWebSocketServer, type WebSocketServer, type WebSocketServerOptions } from "./websocket.ts"

export interface ServeRelayLimits {
  readonly maxConcurrentStreams: number
  readonly maxFrameBytes: number
  readonly reconnectMaxMs: number
}

export interface ServeOptions {
  readonly hostname: string
  readonly port: number
  readonly serverRevision?: string
  readonly connections?: ReadonlyArray<ManagedConnectionConfig>
  readonly relayLimits?: ServeRelayLimits
}

export interface ProtocolServerHandle extends WebSocketServer {
  readonly connections: ConnectionManager
}

const DEFAULT_RELAY_LIMITS: ServeRelayLimits = {
  maxConcurrentStreams: 64,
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

        const limits = options.relayLimits ?? DEFAULT_RELAY_LIMITS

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
            })
            const connections = new ConnectionManager({
              db,
              serverRevision: options.serverRevision ?? "unknown",
              handlers,
              onClose,
              retainedOriginal,
              stagedUploadOriginal,
              maxConcurrentStreams: limits.maxConcurrentStreams,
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
