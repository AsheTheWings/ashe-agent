import {
  SessionEvent,
  SessionObservation,
  methods,
  type ClientTitleRegistration,
  type ClientToolDeclaration,
  type ClientToolOutcome,
  type MethodName,
  type ParamsOf,
  type ResultOf,
} from "@ashe-agent/protocol"
import { Redacted, Schema } from "effect"
import type { WebSessionState } from "@ashe-agent/web-shared/web-state"
import { WebArtifactServiceError } from "./artifacts/service.ts"
import type { WebStore } from "./store.ts"

const MAX_TOOL_RESPONSE_BYTES = 1024 * 1024

type Pending = {
  readonly method: MethodName
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
}

type ToolInvokeParams = {
  readonly invocationId: string
  readonly sessionId: string
  readonly tool: string
  readonly arguments: unknown
}

type ToolCancelParams = {
  readonly invocationId: string
  readonly sessionId: string
  readonly reason: string
}

export type RegisteredToolHandler = {
  readonly providerId: string
  readonly namespace: string
  readonly permission: string
  readonly toolset: string | null
  readonly declarations: ReadonlyArray<ClientToolDeclaration>
  readonly execute: (
    toolName: string,
    sessionId: string,
    args: unknown,
    signal: AbortSignal,
  ) => Promise<{ readonly outcome: ClientToolOutcome; readonly content: string }>
}

export const truncateUtf8 = (text: string, maxBytes: number): string => {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  const suffix = "\n… [truncated]"
  const suffixBytes = Buffer.byteLength(suffix, "utf8")
  if (maxBytes <= suffixBytes) {
    let end = Math.max(0, maxBytes)
    const suffixBuf = Buffer.from(suffix, "utf8")
    while (end > 0 && (suffixBuf[end]! & 0xc0) === 0x80) end -= 1
    return suffixBuf.subarray(0, end).toString("utf8")
  }
  const buf = Buffer.from(text, "utf8")
  let end = maxBytes - suffixBytes
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1
  return `${buf.subarray(0, end).toString("utf8")}${suffix}`
}

/** A server-side Harness Client connection used by `packages/web/backend`. */
class HarnessConnection {
  private readonly pending = new Map<number, Pending>()
  private nextId = 1
  private closed = false
  private readonly opened: Promise<void>
  private readonly socket: WebSocket

  constructor(
    url: string,
    private readonly onEvent: (event: SessionEvent) => void,
    private readonly onClose: () => void,
    private readonly onToolInvoke?: (params: ToolInvokeParams) => void,
    private readonly onToolCancel?: (params: ToolCancelParams) => void,
  ) {
    let resolveOpen = () => {}
    let rejectOpen = (_error: Error) => {}
    this.opened = new Promise<void>((resolve, reject) => {
      resolveOpen = resolve
      rejectOpen = reject
    })
    this.opened.catch(() => {})
    const socket = new WebSocket(url)
    socket.onopen = () => resolveOpen()
    socket.onmessage = (message) => {
      if (typeof message.data !== "string") return
      let parsed: unknown
      try {
        parsed = JSON.parse(message.data)
      } catch {
        socket.close(4002, "malformed harness message")
        return
      }
      if (parsed === null || typeof parsed !== "object") return
      const envelope = parsed as { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown }
      if (envelope.method === "session.event") {
        const event = Schema.decodeUnknownResult(SessionEvent)(envelope.params)
        if (event._tag === "Success") this.onEvent(event.success)
        return
      }
      if (envelope.method === "client.tool.invoke") {
        const params = envelope.params as Record<string, unknown> | null
        if (
          params !== null &&
          typeof params === "object" &&
          typeof params.invocationId === "string" &&
          typeof params.sessionId === "string" &&
          typeof params.tool === "string"
        ) {
          this.onToolInvoke?.({
            invocationId: params.invocationId,
            sessionId: params.sessionId,
            tool: params.tool,
            arguments: params.arguments,
          })
        }
        return
      }
      if (envelope.method === "client.tool.cancel") {
        const params = envelope.params as Record<string, unknown> | null
        if (
          params !== null &&
          typeof params === "object" &&
          typeof params.invocationId === "string" &&
          typeof params.sessionId === "string"
        ) {
          this.onToolCancel?.({
            invocationId: params.invocationId,
            sessionId: params.sessionId,
            reason: typeof params.reason === "string" ? params.reason : "canceled",
          })
        }
        return
      }
      if (typeof envelope.id !== "number") return
      const request = this.pending.get(envelope.id)
      if (request === undefined) return
      this.pending.delete(envelope.id)
      if (envelope.error !== undefined) {
        const errObj = envelope.error as { message?: unknown } | null
        const detail = errObj !== null && typeof errObj === "object" && typeof errObj.message === "string" ? `: ${errObj.message}` : ""
        request.reject(new Error(`the harness refused ${request.method}${detail}`))
        return
      }
      const decoded = Schema.decodeUnknownResult(methods[request.method].result as Schema.Codec<unknown, unknown>)(envelope.result)
      if (decoded._tag === "Failure") {
        request.reject(new Error(`the harness answered ${request.method} with a malformed result`))
        return
      }
      request.resolve(decoded.success)
    }
    socket.onclose = () => {
      this.closed = true
      rejectOpen(new Error("the harness connection closed"))
      for (const request of this.pending.values()) request.reject(new Error("the harness connection closed"))
      this.pending.clear()
      this.onClose()
    }
    this.socket = socket
  }

  async call<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
    await this.opened
    if (this.closed) throw new Error("the harness connection closed")
    const id = this.nextId++
    const answer = new Promise<unknown>((resolve, reject) => this.pending.set(id, { method, resolve, reject }))
    this.socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
    return (await answer) as ResultOf<M>
  }

  close() {
    this.closed = true
    this.socket.close(1000, "observer stopped")
  }
}

export type RegisteredTitleBatch = {
  readonly providerId: string
  readonly titles: ReadonlyArray<ClientTitleRegistration>
}

export type ObserverOptions = {
  readonly harnessUrl: string
  readonly token: string | Redacted.Redacted<string>
  readonly store: WebStore
  readonly now: () => number
  readonly onChange: (changed: ReadonlyArray<WebSessionState>) => void
  readonly onStatus?: (connected: boolean) => void
  readonly toolHandlers?: ReadonlyArray<RegisteredToolHandler>
  readonly titleRegistrations?: ReadonlyArray<RegisteredTitleBatch>
  readonly onSessionRewound?: (sessionId: string) => void | Promise<void>
}

/**
 * The persistent Web Backend Harness Client: discovers and reconciles harness
 * sessions, registers Web-owned titles and tools on connect and reconnect,
 * executes dispatched `client.tool.invoke` calls, stores images via `content.store`,
 * and forwards `session.notify` wake-up notifications.
 */
export class WebObserver {
  private stopped = false
  private connection: HarnessConnection | null = null
  private retry = 1_000
  private timer: ReturnType<typeof setTimeout> | null = null
  private discovery: ReturnType<typeof setInterval> | null = null
  private discovering: { readonly connection: HarnessConnection; readonly promise: Promise<void> } | null = null
  private readonly subscribed = new Set<string>()
  private readonly working = new Map<string, boolean>()
  private readonly needsHuman = new Map<string, boolean>()
  private readonly available = new Map<string, boolean>()
  private readonly invocations = new Map<string, AbortController>()
  private readonly handlers: ReadonlyArray<RegisteredToolHandler>
  private readonly toolMap = new Map<string, RegisteredToolHandler>()

  constructor(private readonly options: ObserverOptions) {
    this.handlers = options.toolHandlers ?? []
    for (const handler of this.handlers) {
      for (const decl of handler.declarations) {
        this.toolMap.set(`${handler.namespace}_${decl.name}`, handler)
      }
    }
  }

  start() {
    this.stopped = false
    this.connect()
  }

  stop() {
    this.stopped = true
    if (this.timer !== null) clearTimeout(this.timer)
    if (this.discovery !== null) clearInterval(this.discovery)
    this.timer = null
    this.discovery = null
    this.abortAllInvocations()
    this.connection?.close()
    this.connection = null
    this.subscribed.clear()
    this.options.store.setObserverConnected(false, this.options.now())
    this.options.onStatus?.(false)
  }

  /** Sends an idempotent developer notification to a Harness session over the persistent connection. */
  async notifySession(params: {
    readonly sessionId: string
    readonly notificationId: string
    readonly heading: string
    readonly body: string
    readonly source?: string
  }): Promise<{ readonly inputId: string; readonly notificationId: string; readonly deduplicated: boolean }> {
    const connection = this.connection
    if (connection === null || this.stopped) {
      throw new WebArtifactServiceError("unavailable", "the web backend is not connected to the harness")
    }
    try {
      return await connection.call("session.notify", params)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes("connection closed")) {
        throw new WebArtifactServiceError("unavailable", message)
      }
      throw new WebArtifactServiceError("invalid", message)
    }
  }

  /** Stores a validated raster image on the Harness via `content.store` with optional opaque metadata. */
  async storeContent(params: {
    readonly sessionId: string
    readonly mediaType: string
    readonly filename?: string
    readonly bytes: Uint8Array
    readonly metadata?: Readonly<Record<string, unknown>>
  }): Promise<{ readonly storedContentId: string; readonly contentId: string; readonly mediaType: string; readonly byteLength: number }> {
    const connection = this.connection
    if (connection === null || this.stopped) {
      throw new WebArtifactServiceError("unavailable", "the web backend is not connected to the harness")
    }
    try {
      return await connection.call("content.store", {
        sessionId: params.sessionId,
        mediaType: params.mediaType,
        name: params.filename ?? "attachment.png",
        dataBase64: Buffer.from(params.bytes).toString("base64"),
        ...(params.metadata === undefined ? {} : { metadata: { ...params.metadata } }),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes("connection closed")) {
        throw new WebArtifactServiceError("unavailable", message)
      }
      throw new WebArtifactServiceError("invalid", message)
    }
  }

  private abortAllInvocations() {
    for (const controller of this.invocations.values()) {
      controller.abort()
    }
    this.invocations.clear()
  }

  private connect() {
    if (this.stopped) return
    const connection = new HarnessConnection(
      this.options.harnessUrl,
      (event) => void this.event(event),
      () => this.lost(connection),
      (params) => void this.handleToolInvoke(connection, params),
      (params) => this.handleToolCancel(params),
    )
    this.connection = connection
    void (async () => {
      try {
        const token = typeof this.options.token === "string" ? this.options.token : Redacted.value(this.options.token)
        await connection.call("auth.authenticate", { token, protocolVersion: 1 })
        await connection.call("client.setActions", { actions: [] })
        for (const batch of this.options.titleRegistrations ?? []) {
          if (batch.titles.length === 0) continue
          await connection.call("client.registerTitles", {
            providerId: batch.providerId,
            titles: [...batch.titles],
          })
        }
        for (const handler of this.handlers) {
          await connection.call("client.registerTools", {
            providerId: handler.providerId,
            namespace: handler.namespace,
            permission: handler.permission,
            toolset: handler.toolset,
            tools: [...handler.declarations],
          })
        }
        if (this.stopped || this.connection !== connection) return
        this.retry = 1_000
        this.options.store.setObserverConnected(true, this.options.now())
        this.options.onStatus?.(true)
        await this.discover(connection)
        if (this.stopped || this.connection !== connection) return
        this.discovery = setInterval(() => {
          void this.discover(connection).catch(() => {
            if (this.connection === connection) connection.close()
          })
        }, 5_000)
      } catch {
        connection.close()
      }
    })()
  }

  private lost(connection: HarnessConnection) {
    if (this.connection !== connection) return
    this.connection = null
    this.subscribed.clear()
    this.abortAllInvocations()
    if (this.discovery !== null) clearInterval(this.discovery)
    this.discovery = null
    this.options.store.setObserverConnected(false, this.options.now())
    this.options.onStatus?.(false)
    if (this.stopped) return
    this.timer = setTimeout(() => this.connect(), this.retry)
    this.retry = Math.min(this.retry * 2, 30_000)
  }

  private async handleToolInvoke(connection: HarnessConnection, params: ToolInvokeParams) {
    const handler = this.toolMap.get(params.tool)
    if (handler === undefined || this.stopped || this.connection !== connection) return
    const controller = new AbortController()
    this.invocations.set(params.invocationId, controller)
    let result: { readonly outcome: ClientToolOutcome; readonly content: string }
    try {
      result = await handler.execute(params.tool, params.sessionId, params.arguments, controller.signal)
    } catch (error) {
      result = {
        outcome: "failed",
        content: error instanceof Error ? error.message : String(error),
      }
    } finally {
      this.invocations.delete(params.invocationId)
    }
    if (controller.signal.aborted || this.stopped || this.connection !== connection) return
    await connection
      .call("client.tool.respond", {
        invocationId: params.invocationId,
        outcome: result.outcome,
        content: truncateUtf8(result.content, MAX_TOOL_RESPONSE_BYTES),
      })
      .catch(() => {})
  }

  private handleToolCancel(params: ToolCancelParams) {
    const controller = this.invocations.get(params.invocationId)
    if (controller === undefined) return
    this.invocations.delete(params.invocationId)
    controller.abort(new Error(params.reason))
  }

  private discover(connection: HarnessConnection): Promise<void> {
    if (this.discovering !== null && this.discovering.connection === connection) return this.discovering.promise
    const promise = (async () => {
      const { sessions } = await connection.call("session.list", {})
      if (this.stopped || this.connection !== connection) return
      for (const session of sessions) {
        if (this.stopped || this.connection !== connection) return
        this.options.store.ensureSession(session.id, session.createdAt)
        if (this.subscribed.has(session.id)) continue
        const cursor = this.options.store.cursorFor(session.id)
        // First discovery reconciles the owner snapshot; it never replays retained
        // history as fresh work. A known cursor continues from its consumed position.
        await connection.call("session.subscribe", { sessionId: session.id, afterSeq: cursor > 0 ? cursor : session.lastSeq })
        if (this.stopped || this.connection !== connection) return
        this.subscribed.add(session.id)
        await this.observe(connection, session.id)
      }
      if (this.stopped || this.connection !== connection) return
      this.options.store.markReconciled(this.options.now())
    })().finally(() => {
      if (this.discovering?.promise === promise) this.discovering = null
    })
    this.discovering = { connection, promise }
    return promise
  }

  private async observe(connection: HarnessConnection, sessionId: string) {
    const observation = await connection.call("session.observe", { sessionId })
    if (this.stopped || this.connection !== connection) return
    this.applyObservation(sessionId, observation)
  }

  private applyObservation(sessionId: string, observation: typeof SessionObservation.Type) {
    this.working.set(sessionId, observation.execution.activity === "working")
    this.needsHuman.set(sessionId, observation.attention.length > 0)
    this.available.set(sessionId, observation.attention.length > 0)
    const changed = this.options.store.reconcile({
      sessionId,
      cursor: observation.cursor,
      now: this.options.now(),
      working: observation.execution.activity === "working",
      pendingText: observation.pending.some((entry) => entry.kind === "user" && entry.text.trim() !== ""),
      needsHuman: observation.attention.length > 0,
      available: observation.attention.length > 0,
    })
    if (changed.length > 0) this.options.onChange(changed)
  }

  private async event(event: SessionEvent) {
    if (this.stopped) return
    const sessionId = event.sessionId
    const type = event.event.type
    const attention = event.event.type === "ACTION_ATTENTION" ? event.event.needsHumanInput : undefined
    const working =
      type === "RUN_STARTED"
        ? true
        : ["RUN_FINISHED", "RUN_ERROR", "RUN_INTERRUPTED"].includes(type)
          ? false
          : (this.working.get(sessionId) ?? false)
    if (type === "RUN_STARTED" || ["RUN_FINISHED", "RUN_ERROR", "RUN_INTERRUPTED"].includes(type)) {
      this.working.set(sessionId, working)
    }
    if (attention !== undefined) {
      this.needsHuman.set(sessionId, attention)
      this.available.set(sessionId, attention)
    }
    if (type === "ACTION_SETTLED") {
      this.needsHuman.set(sessionId, false)
      this.available.set(sessionId, false)
    }
    const changed = this.options.store.observe({
      sessionId,
      seq: event.seq,
      type,
      now: this.options.now(),
      working,
      needsHuman: this.needsHuman.get(sessionId) ?? false,
      available: this.available.get(sessionId) ?? false,
      pendingText: type === "INPUT_WAITING",
      ...(type === "INPUT_WAITING" ? { senderKind: event.event.sender.kind } : {}),
    })
    if (changed.length > 0) this.options.onChange(changed)
    if (type === "SESSION_REWOUND" && this.options.onSessionRewound !== undefined) {
      void Promise.resolve(this.options.onSessionRewound(sessionId)).catch(() => {})
    }
    if (
      [
        "OBSERVATION_CHANGED",
        "INPUT_WAITING",
        "INPUT_WAITING_UPDATED",
        "INPUT_WAITING_REMOVED",
        "INPUT_WAITING_REORDERED",
        "INPUT_RECEIVED",
        "RUN_STARTED",
        "RUN_FINISHED",
        "RUN_ERROR",
        "RUN_INTERRUPTED",
        "ACTION_ATTENTION",
        "ACTION_SETTLED",
        "SESSION_REWOUND",
        "SELECTION_CHANGED",
      ].includes(type) &&
      this.connection !== null
    ) {
      await this.observe(this.connection, sessionId).catch(() => {})
    }
  }
}
