import { Redacted } from "effect"
import type { BrowserSessionInfo, BrowserSessionView } from "@ashe-agent/protocol"
import type { ToolResult, ToolRun } from "../../agent/tools.ts"
import type { ToolContentPart } from "../../agent/window.ts"
import { BrowserctlMcpClient, type BrowserLiveStreamKind, type McpToolCallResult } from "./client.ts"

export interface BrowserManagerOptions {
  readonly url: string
  readonly token: Redacted.Redacted<string>
  readonly clientName?: string
  readonly clientVersion?: string
  readonly fetchFn?: typeof fetch
  readonly onChange?: (asheSessionId: string, browserSession: BrowserSessionInfo | null) => void
}

interface BoundBrowserSession {
  readonly browserctlSessionId: string
  readonly mcpSessionId?: string
  readonly client: BrowserctlMcpClient
  info: BrowserSessionInfo
}

interface PendingOpen {
  cancelRequested: boolean
  readonly done: Promise<void>
}

const VALID_VIEWS = new Set<string>(["window", "screencast", "none"])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const extractJsonPayload = (result: McpToolCallResult): Record<string, unknown> | null => {
  if (isRecord(result.structuredContent)) return result.structuredContent
  if (!Array.isArray(result.content)) return null
  for (const part of result.content) {
    if (part.type === "text" && typeof part.text === "string") {
      const trimmed = part.text.trim()
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
          const parsed: unknown = JSON.parse(trimmed)
          if (isRecord(parsed)) return parsed
        } catch {
          // Fall through to other parts.
        }
      }
    }
  }
  return null
}

const parseSessionView = (value: unknown, fallback: BrowserSessionView): BrowserSessionView =>
  typeof value === "string" && VALID_VIEWS.has(value) ? (value as BrowserSessionView) : fallback

const describeSource = (source: unknown, fallback: string): string => {
  if (typeof source === "string" && source.length > 0) return source
  if (isRecord(source) && typeof source.type === "string" && source.type.length > 0) {
    return source.type === "profile" && typeof source.name === "string" && source.name.length > 0
      ? `profile:${source.name}`
      : source.type
  }
  return fallback
}

const parseSessionInfo = (
  payload: Record<string, unknown>,
  previous?: BrowserSessionInfo,
): BrowserSessionInfo | null => {
  const rawId =
    typeof payload.id === "string" && payload.id.length > 0
      ? payload.id
      : typeof payload.session_id === "string" && payload.session_id.length > 0
        ? payload.session_id
        : typeof payload.sessionId === "string" && payload.sessionId.length > 0
          ? payload.sessionId
          : previous?.id
  if (rawId === undefined) return null
  const provider =
    typeof payload.provider === "string" && payload.provider.length > 0
      ? payload.provider
      : previous?.provider ?? "unknown"
  const source = describeSource(payload.source, previous?.source ?? "ephemeral")
  const view = parseSessionView(payload.view, previous?.view ?? "none")
  const takeover = typeof payload.takeover === "boolean" ? payload.takeover : previous?.takeover ?? false
  return { id: rawId, provider, source, view, takeover }
}

const sameInfo = (left: BrowserSessionInfo, right: BrowserSessionInfo): boolean =>
  left.id === right.id &&
  left.provider === right.provider &&
  left.source === right.source &&
  left.view === right.view &&
  left.takeover === right.takeover

const mcpContentToParts = (tool: string, result: McpToolCallResult): ReadonlyArray<ToolContentPart> => {
  const parts: Array<ToolContentPart> = []
  for (const part of Array.isArray(result.content) ? result.content : []) {
    if (part.type === "text" && typeof part.text === "string") {
      parts.push({ type: "text", text: part.text })
    } else if (part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
      parts.push({ type: "image", path: `browser:${tool}`, mimeType: part.mimeType, data: part.data })
    } else {
      parts.push({ type: "text", text: JSON.stringify(part) })
    }
  }
  if (parts.length === 0 && result.structuredContent !== undefined) {
    parts.push({ type: "text", text: JSON.stringify(result.structuredContent) })
  }
  return parts
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const looksSessionGone = (message: string): boolean =>
  /\b(session[_\s-]?(not[_\s-]?found|closed|expired|gone|missing)|no active session|bound:\s*false|not bound)\b/i.test(
    message,
  )

const noStoreJson = (status: number, code: string, message: string): Response =>
  new Response(JSON.stringify({ code, message }), {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
    },
  })

/**
 * Owns at most one active `browserctl` MCP + live-view session per `ashe-agent`
 * session. Emits `onChange` whenever the bound session opens, updates, or closes.
 */
export class BrowserManager {
  private readonly url: string
  private readonly token: Redacted.Redacted<string>
  private readonly clientName: string
  private readonly clientVersion: string
  private readonly fetchFn: typeof fetch
  private onChange: ((asheSessionId: string, browserSession: BrowserSessionInfo | null) => void) | undefined
  private readonly sessions = new Map<string, BoundBrowserSession>()
  private readonly pendingOpens = new Map<string, PendingOpen>()
  private readonly pendingCloses = new Map<string, Promise<ToolResult>>()
  private readonly liveClient: BrowserctlMcpClient

  constructor(options: BrowserManagerOptions) {
    this.url = options.url
    this.token = options.token
    this.clientName = options.clientName ?? "ashe-agent"
    this.clientVersion = options.clientVersion ?? "0.0.0"
    this.fetchFn = options.fetchFn ?? fetch
    this.onChange = options.onChange
    this.liveClient = new BrowserctlMcpClient({
      baseUrl: this.url,
      token: Redacted.value(this.token),
      clientName: this.clientName,
      clientVersion: this.clientVersion,
      fetchFn: this.fetchFn,
    })
  }

  setOnChange(listener: (asheSessionId: string, browserSession: BrowserSessionInfo | null) => void): void {
    this.onChange = listener
  }

  get(asheSessionId: string): BrowserSessionInfo | null {
    return this.sessions.get(asheSessionId)?.info ?? null
  }

  private createClient(): BrowserctlMcpClient {
    return new BrowserctlMcpClient({
      baseUrl: this.url,
      token: Redacted.value(this.token),
      clientName: this.clientName,
      clientVersion: this.clientVersion,
      fetchFn: this.fetchFn,
    })
  }

  private async clearBinding(asheSessionId: string, emit: boolean): Promise<void> {
    const existing = this.sessions.get(asheSessionId)
    if (existing === undefined) return
    this.sessions.delete(asheSessionId)
    await existing.client.close()
    if (emit) this.onChange?.(asheSessionId, null)
  }

  private updateBindingInfo(asheSessionId: string, bound: BoundBrowserSession, info: BrowserSessionInfo): void {
    const changed = !sameInfo(bound.info, info)
    bound.info = info
    if (this.sessions.get(asheSessionId) === bound && changed) {
      this.onChange?.(asheSessionId, info)
    }
  }

  async open(
    asheSessionId: string,
    args: Readonly<Record<string, unknown>>,
    run: ToolRun,
  ): Promise<ToolResult> {
    if (this.pendingOpens.has(asheSessionId)) {
      return {
        outcome: "failed",
        content: "browser_open failed: a browser session open is already in progress for this session",
      }
    }
    const existing = this.sessions.get(asheSessionId)
    if (existing !== undefined) {
      return {
        outcome: "failed",
        content: `browser_open failed: a browser session (${existing.browserctlSessionId}) is already open for this session; call browser_close first or inspect it with browser_status`,
      }
    }

    let resolveDone!: () => void
    const pending: PendingOpen = {
      cancelRequested: false,
      done: new Promise<void>((resolve) => {
        resolveDone = resolve
      }),
    }
    this.pendingOpens.set(asheSessionId, pending)

    const client = this.createClient()
    try {
      const result = await client.callTool("session_open", args, { signal: run.signal })
      const parts = mcpContentToParts("browser_open", result)
      if (result.isError === true) {
        await client.close()
        return { outcome: "failed", content: parts.length > 0 ? parts : "browser_open failed" }
      }
      const payload = extractJsonPayload(result)
      const info = payload === null ? null : parseSessionInfo(payload)
      if (info === null) {
        await client.close()
        return {
          outcome: "failed",
          content: "browser_open failed: browserctl session_open response did not include a session id",
        }
      }
      if (pending.cancelRequested) {
        await client.callTool("session_close", {}).catch(() => {})
        await client.close()
        return { outcome: "failed", content: "browser_open canceled" }
      }
      const bound: BoundBrowserSession = {
        browserctlSessionId: info.id,
        ...(client.mcpSessionId === undefined ? {} : { mcpSessionId: client.mcpSessionId }),
        client,
        info,
      }
      this.sessions.set(asheSessionId, bound)
      this.onChange?.(asheSessionId, info)
      return { outcome: "success", content: parts.length > 0 ? parts : JSON.stringify(info) }
    } catch (error) {
      await client.close()
      if (pending.cancelRequested || run.signal.aborted) return { outcome: "failed", content: "browser_open canceled" }
      return { outcome: "failed", content: `browser_open failed: ${messageOf(error)}` }
    } finally {
      if (this.pendingOpens.get(asheSessionId) === pending) {
        this.pendingOpens.delete(asheSessionId)
      }
      resolveDone()
    }
  }

  async status(asheSessionId: string, run: ToolRun): Promise<ToolResult> {
    const bound = this.sessions.get(asheSessionId)
    if (bound === undefined) {
      return { outcome: "success", content: JSON.stringify({ bound: false, browserSession: null }) }
    }
    try {
      const result = await bound.client.callTool("session_status", {}, { signal: run.signal })
      const parts = mcpContentToParts("browser_status", result)
      const payload = extractJsonPayload(result)
      if (result.isError === true) {
        const text = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
        if (looksSessionGone(text)) {
          await this.clearBinding(asheSessionId, true)
        }
        return { outcome: "failed", content: parts.length > 0 ? parts : "browser_status failed" }
      }
      if (payload !== null) {
        if (payload.bound === false || payload.state === "closed") {
          await this.clearBinding(asheSessionId, true)
        } else {
          const updated = parseSessionInfo(payload, bound.info)
          if (updated !== null) this.updateBindingInfo(asheSessionId, bound, updated)
        }
      }
      return { outcome: "success", content: parts.length > 0 ? parts : JSON.stringify(bound.info) }
    } catch (error) {
      if (run.signal.aborted) return { outcome: "failed", content: "browser_status canceled" }
      const message = messageOf(error)
      if (looksSessionGone(message)) await this.clearBinding(asheSessionId, true)
      return { outcome: "failed", content: `browser_status failed: ${message}` }
    }
  }

  async close(asheSessionId: string, run?: ToolRun): Promise<ToolResult> {
    const pendingOpen = this.pendingOpens.get(asheSessionId)
    if (pendingOpen !== undefined) {
      pendingOpen.cancelRequested = true
      await pendingOpen.done
      if (!this.sessions.has(asheSessionId) && !this.pendingCloses.has(asheSessionId)) {
        return { outcome: "success", content: "Browser session closed." }
      }
    }
    const existingClose = this.pendingCloses.get(asheSessionId)
    if (existingClose !== undefined) {
      return existingClose
    }
    const bound = this.sessions.get(asheSessionId)
    if (bound === undefined) {
      return { outcome: "success", content: "No active browser session to close." }
    }
    let task!: Promise<ToolResult>
    task = (async (): Promise<ToolResult> => {
      let parts: ReadonlyArray<ToolContentPart> = []
      let failedMessage: string | null = null
      try {
        const result = await bound.client.callTool(
          "session_close",
          {},
          run === undefined ? undefined : { signal: run.signal },
        )
        parts = mcpContentToParts("browser_close", result)
        if (result.isError === true) {
          const text = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
          if (!looksSessionGone(text)) failedMessage = text || "browser_close failed"
        }
      } catch (error) {
        if (run?.signal.aborted) {
          return { outcome: "failed", content: "browser_close canceled" }
        }
        const message = messageOf(error)
        if (!looksSessionGone(message)) failedMessage = message
      } finally {
        await this.clearBinding(asheSessionId, true)
        if (this.pendingCloses.get(asheSessionId) === task) {
          this.pendingCloses.delete(asheSessionId)
        }
      }
      if (failedMessage !== null) {
        return { outcome: "failed", content: `browser_close closed local binding with upstream error: ${failedMessage}` }
      }
      return { outcome: "success", content: parts.length > 0 ? parts : "Browser session closed." }
    })()
    this.pendingCloses.set(asheSessionId, task)
    return task
  }

  async call(
    asheSessionId: string,
    toolName: string,
    mcpToolName: string,
    args: Readonly<Record<string, unknown>>,
    run: ToolRun,
  ): Promise<ToolResult> {
    const bound = this.sessions.get(asheSessionId)
    if (bound === undefined) {
      return {
        outcome: "failed",
        content: `${toolName} failed: no browser session is open for this session; call browser_open first`,
      }
    }
    try {
      const result = await bound.client.callTool(mcpToolName, args, { signal: run.signal })
      const parts = mcpContentToParts(toolName, result)
      if (result.isError === true) {
        const text = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
        if (looksSessionGone(text)) await this.clearBinding(asheSessionId, true)
        return { outcome: "failed", content: parts.length > 0 ? parts : `${toolName} failed` }
      }
      return { outcome: "success", content: parts.length > 0 ? parts : "ok" }
    } catch (error) {
      if (run.signal.aborted) return { outcome: "failed", content: `${toolName} canceled` }
      const message = messageOf(error)
      if (looksSessionGone(message)) await this.clearBinding(asheSessionId, true)
      return { outcome: "failed", content: `${toolName} failed: ${message}` }
    }
  }

  async closeSession(asheSessionId: string): Promise<void> {
    if (
      !this.sessions.has(asheSessionId) &&
      !this.pendingOpens.has(asheSessionId) &&
      !this.pendingCloses.has(asheSessionId)
    ) {
      return
    }
    await this.close(asheSessionId)
  }

  async closeAll(): Promise<void> {
    const ids = new Set<string>([
      ...this.sessions.keys(),
      ...this.pendingOpens.keys(),
      ...this.pendingCloses.keys(),
    ])
    await Promise.allSettled([...ids].map((id) => this.close(id)))
    await this.liveClient.close()
  }

  async openLiveStream(
    asheSessionId: string,
    options: { readonly stream?: BrowserLiveStreamKind; readonly signal: AbortSignal },
  ): Promise<Response> {
    const bound = this.sessions.get(asheSessionId)
    if (bound === undefined) {
      return noStoreJson(404, "not_found", "no browser session is open for this session")
    }
    if (bound.info.view === "none") {
      return noStoreJson(404, "not_found", "live view is not available for this browser session")
    }
    let upstream: Response
    try {
      upstream = await this.liveClient.openLiveStream(bound.browserctlSessionId, bound.info.view, {
        ...(bound.info.view === "screencast" && options.stream !== undefined ? { stream: options.stream } : {}),
        signal: options.signal,
      })
    } catch (error) {
      if (options.signal.aborted) {
        return noStoreJson(499, "canceled", "live view request canceled")
      }
      return noStoreJson(502, "bad_gateway", `failed to reach browserctl live view: ${messageOf(error)}`)
    }
    const headers = new Headers()
    const contentType = upstream.headers.get("content-type")
    if (contentType !== null) headers.set("Content-Type", contentType)
    headers.set("Cache-Control", "no-store")
    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    })
  }
}
