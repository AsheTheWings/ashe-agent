import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import type { BrowserSessionView } from "@ashe-agent/protocol"
import { MCP_CALL_TOOL_TIMEOUT_MS } from "../mcp/servers.ts"

export type BrowserLiveStreamKind = "focused" | "grid"

export interface BrowserctlClientConfig {
  readonly baseUrl: string
  readonly token: string
  readonly clientName?: string
  readonly clientVersion?: string
  readonly fetchFn?: typeof fetch
}

export interface McpToolCallResult {
  readonly content?: ReadonlyArray<Record<string, unknown>>
  readonly structuredContent?: unknown
  readonly isError?: boolean
}

const stripTrailingSlash = (url: string): string => url.replace(/\/+$/, "")

const toWsBaseUrl = (httpUrl: string): string => httpUrl.replace(/^http(s?):\/\//i, "ws$1://")

/**
 * One Streamable HTTP MCP connection to `browserctl` paired with the bearer-auth
 * live-view HTTP helper. Never logs or exposes the configured token.
 */
export class BrowserctlMcpClient {
  private readonly baseUrl: string
  private readonly token: string
  private readonly fetchFn: typeof fetch
  private readonly clientName: string
  private readonly clientVersion: string
  private client: Client | null = null
  private transport: StreamableHTTPClientTransport | null = null
  private closed = false

  constructor(config: BrowserctlClientConfig) {
    this.baseUrl = stripTrailingSlash(config.baseUrl)
    this.token = config.token
    this.fetchFn = config.fetchFn ?? fetch
    this.clientName = config.clientName ?? "ashe-agent"
    this.clientVersion = config.clientVersion ?? "0.0.0"
  }

  get mcpSessionId(): string | undefined {
    return this.transport?.sessionId
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.client !== null) return
    if (this.closed) throw new Error("browserctl client is closed")
    const transport = new StreamableHTTPClientTransport(new URL(`${this.baseUrl}/mcp`), {
      fetch: this.fetchFn,
      requestInit: {
        headers: {
          Authorization: `Bearer ${this.token}`,
        },
      },
    })
    const client = new Client({
      name: this.clientName,
      version: this.clientVersion,
    })
    try {
      await client.connect(transport, {
        ...(signal === undefined ? {} : { signal }),
        timeout: MCP_CALL_TOOL_TIMEOUT_MS,
      })
    } catch (error) {
      await Promise.allSettled([client.close(), transport.close()])
      throw error
    }
    if (this.closed) {
      await Promise.allSettled([client.close(), transport.close()])
      throw new Error("browserctl client closed during connect")
    }
    this.transport = transport
    this.client = client
  }

  async callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<McpToolCallResult> {
    await this.connect(options?.signal)
    const client = this.client
    if (client === null) throw new Error("browserctl client is not connected")
    const result = await client.callTool(
      { name, arguments: { ...args } },
      {
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
        timeout: MCP_CALL_TOOL_TIMEOUT_MS,
      },
    )
    return result as McpToolCallResult
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const client = this.client
    const transport = this.transport
    this.client = null
    this.transport = null
    await Promise.allSettled([
      client?.close() ?? Promise.resolve(),
      transport?.close() ?? Promise.resolve(),
    ])
  }

  async openLiveStream(
    browserctlSessionId: string,
    view: Exclude<BrowserSessionView, "none">,
    options?: { readonly stream?: BrowserLiveStreamKind; readonly signal?: AbortSignal },
  ): Promise<Response> {
    const query =
      view === "screencast" && options?.stream !== undefined
        ? `?stream=${encodeURIComponent(options.stream)}`
        : ""
    const url = `${this.baseUrl}/v1/sessions/${encodeURIComponent(browserctlSessionId)}/live/${view}${query}`
    return this.fetchFn(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${this.token}`,
      },
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    })
  }

  async startTakeover(browserctlSessionId: string, signal?: AbortSignal): Promise<Response> {
    const url = `${this.baseUrl}/v1/sessions/${encodeURIComponent(browserctlSessionId)}/takeover`
    return this.fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
      },
      ...(signal === undefined ? {} : { signal }),
    })
  }

  async releaseTakeover(browserctlSessionId: string, signal?: AbortSignal): Promise<Response> {
    const url = `${this.baseUrl}/v1/sessions/${encodeURIComponent(browserctlSessionId)}/takeover/release`
    return this.fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
      },
      ...(signal === undefined ? {} : { signal }),
    })
  }

  openVncSocket(browserctlSessionId: string): WebSocket {
    const url = `${toWsBaseUrl(this.baseUrl)}/v1/sessions/${encodeURIComponent(browserctlSessionId)}/live/vnc`
    const socket = new WebSocket(url, {
      headers: {
        Authorization: `Bearer ${this.token}`,
      },
    })
    socket.binaryType = "arraybuffer"
    return socket
  }
}
