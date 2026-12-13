import { Context, Effect, Layer, type Redacted } from "effect"
import { startRelayClient } from "../relay/client.ts"
import { sessionHandlers } from "../sessions/handlers.ts"
import { senderOwner } from "../sessions/hub-helpers.ts"
import { Sessions } from "../sessions/hub.ts"
import { Store } from "../store/database.ts"
import { startWebSocketServer, type WebSocketServer, type WebSocketServerOptions } from "./websocket.ts"

export interface ServeRelayOptions {
  readonly url: string
  readonly token: Redacted.Redacted<string>
  readonly maxConcurrentStreams: number
  readonly maxFrameBytes: number
  readonly reconnectMaxMs: number
}

export interface ServeOptions {
  readonly hostname: string
  readonly port: number
  readonly serverRevision?: string
  readonly relay?: ServeRelayOptions
}

/** The listening protocol server over the session hub, stopped when its layer is released. */
export class ProtocolServer extends Context.Service<ProtocolServer, WebSocketServer>()(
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

        return yield* Effect.acquireRelease(
          Effect.sync(() => {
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
            const relay =
              options.relay === undefined
                ? null
                : startRelayClient({
                    db,
                    url: options.relay.url,
                    token: options.relay.token,
                    serverRevision: options.serverRevision ?? "unknown",
                    handlers,
                    onClose,
                    retainedOriginal,
                    stagedUploadOriginal,
                    maxConcurrentStreams: options.relay.maxConcurrentStreams,
                    maxFrameBytes: options.relay.maxFrameBytes,
                    reconnectMaxMs: options.relay.reconnectMaxMs,
                  })
            return {
              url: server.url,
              stop: async () => {
                await relay?.stop()
                await server.stop()
              },
            } satisfies WebSocketServer
          }),
          (server) => Effect.promise(() => server.stop()),
        )
      }),
    )
}

/**
 * Runs the server until interrupted: reports its URL through `onListening`,
 * then waits, releasing the server and the database on interruption.
 */
export const serveProgram = (onListening: (url: string) => void) =>
  Effect.gen(function* () {
    const server = yield* ProtocolServer
    onListening(server.url)
    return yield* Effect.never
  })
