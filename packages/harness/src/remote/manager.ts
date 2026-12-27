import type { Database } from "bun:sqlite"
import { Redacted } from "effect"
import type { ConnectionStatusSnapshot } from "../daemon/ipc.ts"
import type { Connection, Handlers, WebSocketServerOptions } from "../server/websocket.ts"
import { RemoteClient, startRemoteClient, type RemoteSocketFactory } from "./client.ts"

export interface ManagedConnectionConfig {
  readonly name: string
  readonly url: string
  readonly token: Redacted.Redacted<string> | null
  readonly enabled: boolean
}

export interface ConnectionManagerOptions {
  readonly db: Database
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
  readonly connectSocket?: RemoteSocketFactory
}

interface ManagedEntry {
  config: ManagedConnectionConfig
  client: RemoteClient | null
}

/**
 * Manages concurrent named outbound remote connections (`RemoteClient` instances)
 * with hot-reload reconciliation that leaves unchanged connections untouched.
 */
export class ConnectionManager {
  private readonly entries = new Map<string, ManagedEntry>()
  private queue: Promise<void> = Promise.resolve()
  private stopped = false

  constructor(private readonly options: ConnectionManagerOptions) {}

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work)
    this.queue = run.then(
      () => {},
      () => {},
    )
    return run
  }

  private createClient(config: ManagedConnectionConfig): RemoteClient {
    if (config.token === null) {
      throw new Error(`connection ${config.name} is enabled without a connector token`)
    }
    return startRemoteClient({
      db: this.options.db,
      connectionName: config.name,
      url: config.url,
      token: config.token,
      serverRevision: this.options.serverRevision,
      handlers: this.options.handlers,
      ...(this.options.onClose === undefined ? {} : { onClose: this.options.onClose }),
      ...(this.options.onInternalError === undefined ? {} : { onInternalError: this.options.onInternalError }),
      ...(this.options.retainedOriginal === undefined ? {} : { retainedOriginal: this.options.retainedOriginal }),
      ...(this.options.stagedUploadOriginal === undefined
        ? {}
        : { stagedUploadOriginal: this.options.stagedUploadOriginal }),
      ...(this.options.browserLiveStream === undefined
        ? {}
        : { browserLiveStream: this.options.browserLiveStream }),
      ...(this.options.browserVncSocket === undefined
        ? {}
        : { browserVncSocket: this.options.browserVncSocket }),
      maxFrameBytes: this.options.maxFrameBytes,
      reconnectMaxMs: this.options.reconnectMaxMs,
      ...(this.options.connectSocket === undefined ? {} : { connectSocket: this.options.connectSocket }),
    })
  }

  /**
   * Reconciles active connections with `desired`: stops removed or disabled ones,
   * restarts modified ones, starts newly enabled ones, and leaves unchanged
   * active connections running without interruption. Calls are serialized and
   * abort safely if `stop()` is invoked mid-reconciliation.
   */
  reconcile(desired: ReadonlyArray<ManagedConnectionConfig>): Promise<ReadonlyArray<ConnectionStatusSnapshot>> {
    return this.enqueue(async () => {
      if (this.stopped) return []
      const desiredMap = new Map<string, ManagedConnectionConfig>()
      for (const config of desired) desiredMap.set(config.name, config)

      for (const [name, entry] of [...this.entries.entries()]) {
        if (!desiredMap.has(name)) {
          await entry.client?.stop()
          if (this.stopped) return []
          this.entries.delete(name)
        }
      }

      for (const [name, nextConfig] of desiredMap.entries()) {
        if (this.stopped) return []
        const existing = this.entries.get(name)
        if (!nextConfig.enabled) {
          if (existing !== undefined) {
            await existing.client?.stop()
            if (this.stopped) return []
            existing.client = null
            existing.config = nextConfig
          } else {
            this.entries.set(name, { config: nextConfig, client: null })
          }
          continue
        }

        const unchanged =
          existing !== undefined &&
          existing.client !== null &&
          existing.config.enabled &&
          existing.config.url === nextConfig.url &&
          existing.config.token !== null &&
          nextConfig.token !== null &&
          Redacted.value(existing.config.token) === Redacted.value(nextConfig.token)

        if (unchanged) continue

        if (existing?.client !== null && existing?.client !== undefined) {
          await existing.client.stop()
          if (this.stopped) return []
        }
        const client = this.createClient(nextConfig)
        this.entries.set(name, { config: nextConfig, client })
      }

      return this.status()
    })
  }

  /** Returns a read-only diagnostic snapshot of every configured connection. */
  status(): ReadonlyArray<ConnectionStatusSnapshot> {
    return [...this.entries.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, entry]) => {
        if (!entry.config.enabled || entry.client === null) {
          return {
            name,
            url: entry.config.url,
            enabled: entry.config.enabled,
            status: "disabled" as const,
            rejectionCode: null,
            activeHttp: 0,
            reconnectAttempts: 0,
          }
        }
        const snap = entry.client.state()
        return {
          name,
          url: entry.config.url,
          enabled: true,
          status: snap.status,
          rejectionCode: snap.rejectionCode,
          activeHttp: snap.activeHttp,
          reconnectAttempts: snap.reconnectAttempts,
        }
      })
  }

  /** Stops every managed connection cleanly, waiting for any in-flight reconciliation to drain. */
  stop(): Promise<void> {
    this.stopped = true
    return this.enqueue(async () => {
      const stops = [...this.entries.values()].map((entry) => entry.client?.stop() ?? Promise.resolve())
      await Promise.allSettled(stops)
      this.entries.clear()
    })
  }
}
