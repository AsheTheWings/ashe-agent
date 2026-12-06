import { ErrorCode, type ArtifactCommandDeclaration, type ArtifactInteractActionResult } from "@ashe-agent/protocol"
import type { CuratedRuntimeModules } from "./runtime-loader.ts"
export {
  WEB_ARTIFACT_SANDBOX_PATH,
  buildArtifactSandboxCsp,
  buildArtifactSandboxShellHtml,
  buildArtifactSandboxUrl,
  validateArtifactSandboxAllowlist,
  validateArtifactSandboxOrigin,
} from "@ashe-agent/web-shared/artifact-sandbox-shell"

/** Encodes raw bytes as pure ASCII base64 (`[A-Za-z0-9+/=]`) safe inside postMessage payloads. */
export const bytesToBase64 = (bytes: Uint8Array): string => {
  if (bytes.byteLength === 0) return ""
  const parts: Array<string> = []
  for (let offset = 0; offset < bytes.byteLength; offset += 16_384) {
    parts.push(String.fromCharCode(...bytes.subarray(offset, Math.min(bytes.byteLength, offset + 16_384))))
  }
  return btoa(parts.join(""))
}

/** Generates a per-mount cryptographic hex token (for bridge `channelId` and cache-bust keys). */
export const randomSandboxToken = (byteLength = 16): string => {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")
}

export type ArtifactBridgePorts = {
  readonly channelId: string
  readonly sessionId: string
  readonly artifactId: string
  readonly getTargetWindow: () => MessageEventSource | null
  readonly postToIframe: (message: Record<string, unknown>) => void
  readonly getRuntimeModules: () => Promise<CuratedRuntimeModules>
  readonly getBundleBase64: () => string
  readonly getMetaSnapshot: () => {
    readonly artifactId: string
    readonly title: string
    readonly description: string
    readonly revision: number
  }
  readonly getInitialState: () => { readonly state: unknown; readonly stateVersion: number }
  readonly getThemeSnapshot: () => { readonly theme: "light" | "dark"; readonly cssVars: Readonly<Record<string, string>> }
  readonly persistState: (
    mode: "replace" | "patch",
    state: unknown,
    expectedStateVersion?: number,
  ) => Promise<{ readonly state: unknown; readonly stateVersion: number }>
  readonly refreshState: () => Promise<{ readonly state: unknown; readonly stateVersion: number }>
  readonly emitEvent: (input: {
    readonly submissionId: string
    readonly eventType: string
    readonly summary: string
    readonly payload: unknown
    readonly delivery: "steer" | "queue"
  }) => Promise<void>
  readonly onReady: () => void
  readonly onRuntimeError: (message: string) => void
  readonly onRateLimited?: (message: string) => void
  readonly allowOrigins?: ReadonlyArray<string>
  readonly stateCoalesceMs?: number
  readonly eventMinIntervalMs?: number
  readonly eventWindowMs?: number
  readonly eventMaxInWindow?: number
  readonly commandTimeoutMs?: number
  readonly now?: () => number
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
}

type PendingStateWrite = {
  readonly mode: "replace" | "patch"
  readonly state: unknown
  readonly expectedStateVersion?: number
  readonly requestIds: Array<string>
}

/**
 * Host-side postMessage bridge controller bound to one cryptographic per-mount `channelId`.
 * Validates origin/source/channelId, coalesces state writes with optimistic conflict recovery,
 * enforces per-mount wake-up event cooldown/burst rate limits, and routes live commands.
 */
export class ArtifactBridgeController {
  private disposed = false
  private ready = false
  private runtimeInitSent = false
  private readonly now: () => number
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void
  private readonly eventTimestamps: Array<number> = []
  private pendingStateWrite: PendingStateWrite | null = null
  private stateFlushTimer: unknown = null
  private stateFlushing = false
  private commandSeq = 0
  private readonly pendingCommands = new Map<
    string,
    {
      readonly resolve: (result: ArtifactInteractActionResult) => void
      readonly timer: unknown
    }
  >()

  constructor(private readonly ports: ArtifactBridgePorts) {
    this.now = ports.now ?? Date.now
    this.setTimer = ports.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = ports.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  }

  get isReady(): boolean {
    return this.ready && !this.disposed
  }

  /** Handles an incoming `window` `message` event; ignores spoofed sources, origins, or channelIds. */
  handleMessage(event: { readonly source: MessageEventSource | null; readonly origin: string; readonly data: unknown }): boolean {
    if (this.disposed) return false
    const expectedWindow = this.ports.getTargetWindow()
    if (expectedWindow === null || event.source !== expectedWindow) return false
    const allowedOrigins = this.ports.allowOrigins ?? ["null"]
    if (!allowedOrigins.includes(event.origin)) return false
    const data = event.data
    if (data === null || typeof data !== "object") return false
    const msg = data as Record<string, unknown>
    if (msg.channelId !== this.ports.channelId) return false
    const type = msg.type
    if (typeof type !== "string") return false

    if (type === "bootstrap_ready") {
      void this.sendRuntimeInit()
      return true
    }
    if (type === "ready") {
      if (!this.ready) {
        this.ready = true
        this.ports.onReady()
      }
      return true
    }
    if (type === "runtime_error") {
      this.ports.onRuntimeError(typeof msg.message === "string" ? msg.message : "Artifact runtime error")
      return true
    }
    if (type === "state_set" && typeof msg.requestId === "string") {
      const mode = msg.mode === "replace" ? "replace" : "patch"
      const expected = typeof msg.expectedStateVersion === "number" ? msg.expectedStateVersion : undefined
      this.enqueueStateWrite(msg.requestId, mode, msg.state, expected)
      return true
    }
    if (type === "event_emit" && typeof msg.requestId === "string") {
      void this.handleEventEmit(msg.requestId, msg)
      return true
    }
    if (type === "command_result" && typeof msg.requestId === "string") {
      const waiter = this.pendingCommands.get(msg.requestId)
      if (waiter !== undefined) {
        this.clearTimer(waiter.timer)
        this.pendingCommands.delete(msg.requestId)
        waiter.resolve(normalizeCommandResult(msg.result))
      }
      return true
    }
    return false
  }

  pushStateUpdate(state: unknown, stateVersion: number) {
    if (this.disposed) return
    this.ports.postToIframe({
      channelId: this.ports.channelId,
      type: "state_update",
      state,
      stateVersion,
    })
  }

  pushMetaUpdate(meta: {
    readonly title: string
    readonly description: string
    readonly commands: ReadonlyArray<ArtifactCommandDeclaration>
  }) {
    if (this.disposed) return
    this.ports.postToIframe({
      channelId: this.ports.channelId,
      type: "meta_update",
      title: meta.title,
      description: meta.description,
      commands: meta.commands,
    })
  }

  pushThemeUpdate(theme: "light" | "dark", cssVars: Readonly<Record<string, string>>) {
    if (this.disposed) return
    this.ports.postToIframe({
      channelId: this.ports.channelId,
      type: "theme_update",
      theme,
      cssVars,
    })
  }

  /** Executes a live command inside the mounted iframe under a bounded deadline. */
  executeCommand(command: string, args: unknown): Promise<ArtifactInteractActionResult> {
    if (this.disposed || !this.ready) {
      return Promise.resolve({
        ok: false,
        code: "not_mounted",
        message: "artifact iframe is not mounted and ready",
      })
    }
    const requestId = `cmd_${++this.commandSeq}`
    const timeoutMs = this.ports.commandTimeoutMs ?? 15_000
    return new Promise<ArtifactInteractActionResult>((resolve) => {
      const timer = this.setTimer(() => {
        if (this.pendingCommands.delete(requestId)) {
          resolve({
            ok: false,
            code: "timeout",
            message: `artifact command ${JSON.stringify(command)} timed out after ${timeoutMs} ms`,
          })
        }
      }, timeoutMs)
      this.pendingCommands.set(requestId, { resolve, timer })
      this.ports.postToIframe({
        channelId: this.ports.channelId,
        type: "command",
        requestId,
        command,
        args,
      })
    })
  }

  dispose() {
    this.disposed = true
    this.ready = false
    if (this.stateFlushTimer !== null) {
      this.clearTimer(this.stateFlushTimer)
      this.stateFlushTimer = null
    }
    this.pendingStateWrite = null
    for (const [id, waiter] of this.pendingCommands) {
      this.clearTimer(waiter.timer)
      this.pendingCommands.delete(id)
      waiter.resolve({
        ok: false,
        code: "not_mounted",
        message: "artifact iframe unmounted before command completed",
      })
    }
  }

  private async sendRuntimeInit() {
    if (this.runtimeInitSent) return
    this.runtimeInitSent = true
    try {
      const modules = await this.ports.getRuntimeModules()
      if (this.disposed) return
      const initial = this.ports.getInitialState()
      const themeSnap = this.ports.getThemeSnapshot()
      const meta = this.ports.getMetaSnapshot()
      const bundleBase64 = this.ports.getBundleBase64()
      this.ports.postToIframe({
        channelId: this.ports.channelId,
        type: "runtime_init",
        meta,
        bundleBase64,
        modules,
        initialState: initial.state,
        stateVersion: initial.stateVersion,
        theme: themeSnap.theme,
        cssVars: themeSnap.cssVars,
      })
    } catch (error) {
      this.runtimeInitSent = false
      if (!this.disposed) {
        this.ports.onRuntimeError(error instanceof Error ? error.message : String(error))
      }
    }
  }

  private enqueueStateWrite(
    requestId: string,
    mode: "replace" | "patch",
    state: unknown,
    expectedStateVersion?: number,
  ) {
    if (this.pendingStateWrite === null) {
      this.pendingStateWrite = {
        mode,
        state,
        ...(expectedStateVersion === undefined ? {} : { expectedStateVersion }),
        requestIds: [requestId],
      }
    } else if (
      mode === "patch" &&
      this.pendingStateWrite.mode === "patch" &&
      isPlainRecord(this.pendingStateWrite.state) &&
      isPlainRecord(state)
    ) {
      this.pendingStateWrite = {
        mode: "patch",
        state: { ...this.pendingStateWrite.state, ...state },
        ...(this.pendingStateWrite.expectedStateVersion === undefined
          ? {}
          : { expectedStateVersion: this.pendingStateWrite.expectedStateVersion }),
        requestIds: [...this.pendingStateWrite.requestIds, requestId],
      }
    } else if (mode === "patch" && this.pendingStateWrite.mode === "replace") {
      if (isPlainRecord(this.pendingStateWrite.state) && isPlainRecord(state)) {
        this.pendingStateWrite = {
          mode: "replace",
          state: { ...this.pendingStateWrite.state, ...state },
          ...(this.pendingStateWrite.expectedStateVersion === undefined
            ? {}
            : { expectedStateVersion: this.pendingStateWrite.expectedStateVersion }),
          requestIds: [...this.pendingStateWrite.requestIds, requestId],
        }
      } else {
        this.ports.postToIframe({
          channelId: this.ports.channelId,
          type: "response",
          requestId,
          ok: false,
          error: "cannot patch non-object artifact state",
        })
        return
      }
    } else {
      this.pendingStateWrite = {
        mode,
        state,
        ...(expectedStateVersion === undefined ? {} : { expectedStateVersion }),
        requestIds: [...this.pendingStateWrite.requestIds, requestId],
      }
    }

    if (this.stateFlushing || this.stateFlushTimer !== null) return
    const delay = this.ports.stateCoalesceMs ?? 80
    this.stateFlushTimer = this.setTimer(() => {
      this.stateFlushTimer = null
      void this.flushStateWrites()
    }, delay)
  }

  private async flushStateWrites() {
    if (this.disposed || this.stateFlushing || this.pendingStateWrite === null) return
    this.stateFlushing = true
    const batch = this.pendingStateWrite
    this.pendingStateWrite = null
    try {
      let updated: { readonly state: unknown; readonly stateVersion: number }
      try {
        updated = await this.ports.persistState(batch.mode, batch.state, batch.expectedStateVersion)
      } catch (error) {
        // Optimistic conflict recovery: hydrate authoritative state and retry once with fresh stateVersion.
        if (isConflictError(error)) {
          const fresh = await this.ports.refreshState()
          if (this.disposed) return
          this.pushStateUpdate(fresh.state, fresh.stateVersion)
          updated = await this.ports.persistState(batch.mode, batch.state, fresh.stateVersion)
        } else {
          throw error
        }
      }
      if (this.disposed) return
      this.pushStateUpdate(updated.state, updated.stateVersion)
      for (const reqId of batch.requestIds) {
        this.ports.postToIframe({
          channelId: this.ports.channelId,
          type: "response",
          requestId: reqId,
          ok: true,
          value: updated,
        })
      }
    } catch (error) {
      if (!this.disposed) {
        const message = error instanceof Error ? error.message : String(error)
        for (const reqId of batch.requestIds) {
          this.ports.postToIframe({
            channelId: this.ports.channelId,
            type: "response",
            requestId: reqId,
            ok: false,
            error: message,
          })
        }
      }
    } finally {
      this.stateFlushing = false
      if (!this.disposed && this.pendingStateWrite !== null) {
        const delay = this.ports.stateCoalesceMs ?? 80
        this.stateFlushTimer = this.setTimer(() => {
          this.stateFlushTimer = null
          void this.flushStateWrites()
        }, delay)
      }
    }
  }

  private async handleEventEmit(requestId: string, msg: Record<string, unknown>) {
    const minIntervalMs = this.ports.eventMinIntervalMs ?? 1_500
    const windowMs = this.ports.eventWindowMs ?? 30_000
    const maxInWindow = this.ports.eventMaxInWindow ?? 5
    const now = this.now()
    const cutoff = now - windowMs
    while (this.eventTimestamps.length > 0 && this.eventTimestamps[0]! <= cutoff) {
      this.eventTimestamps.shift()
    }
    const last = this.eventTimestamps.at(-1)
    if (last !== undefined && now - last < minIntervalMs) {
      const retryAfterMs = minIntervalMs - (now - last)
      const message = `Artifact wake-up events are rate-limited; try again in ${Math.ceil(retryAfterMs / 1000)}s.`
      this.ports.onRateLimited?.(message)
      this.ports.postToIframe({
        channelId: this.ports.channelId,
        type: "response",
        requestId,
        ok: true,
        value: { ok: false, error: "rate_limited", retryAfterMs },
      })
      return
    }
    if (this.eventTimestamps.length >= maxInWindow) {
      const retryAfterMs = Math.max(1, this.eventTimestamps[0]! + windowMs - now)
      const message = `Too many artifact wake-up events; wait ${Math.ceil(retryAfterMs / 1000)}s before sending another.`
      this.ports.onRateLimited?.(message)
      this.ports.postToIframe({
        channelId: this.ports.channelId,
        type: "response",
        requestId,
        ok: true,
        value: { ok: false, error: "rate_limited", retryAfterMs },
      })
      return
    }
    this.eventTimestamps.push(now)
    try {
      await this.ports.emitEvent({
        submissionId: crypto.randomUUID(),
        eventType: typeof msg.eventType === "string" ? msg.eventType : "event",
        summary: typeof msg.summary === "string" ? msg.summary : "",
        payload: msg.payload === undefined ? null : msg.payload,
        delivery: msg.delivery === "queue" ? "queue" : "steer",
      })
      if (!this.disposed) {
        this.ports.postToIframe({
          channelId: this.ports.channelId,
          type: "response",
          requestId,
          ok: true,
          value: { ok: true },
        })
      }
    } catch (error) {
      if (!this.disposed) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.toLowerCase().includes("rate limit")) {
          this.ports.onRateLimited?.(message)
        }
        this.ports.postToIframe({
          channelId: this.ports.channelId,
          type: "response",
          requestId,
          ok: true,
          value: { ok: false, error: message },
        })
      }
    }
  }
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const isConflictError = (error: unknown): boolean => {
  if (error === null || typeof error !== "object") return false
  const candidate = error as { code?: unknown; message?: unknown }
  if (candidate.code !== ErrorCode.conflict && candidate.code !== "conflict") return false
  if (typeof candidate.message === "string" && candidate.message.toLowerCase().includes("rate limit")) {
    return false
  }
  return true
}

const normalizeCommandResult = (raw: unknown): ArtifactInteractActionResult => {
  if (raw !== null && typeof raw === "object") {
    const obj = raw as Record<string, unknown>
    if (obj.ok === true) {
      return { ok: true, value: obj.value === undefined ? null : obj.value }
    }
    if (obj.ok === false) {
      const code =
        obj.code === "not_mounted" ||
        obj.code === "unknown_command" ||
        obj.code === "command_failed" ||
        obj.code === "timeout"
          ? obj.code
          : "command_failed"
      return {
        ok: false,
        code,
        message: typeof obj.message === "string" ? obj.message : "Artifact command failed",
      }
    }
  }
  return { ok: false, code: "command_failed", message: "Malformed command response from artifact iframe" }
}
