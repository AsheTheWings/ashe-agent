import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { basename, extname } from "node:path"
import {
  PROTOCOL_VERSION,
  type CheckpointWindowSnapshotSummary,
  type MethodName,
  type ModelCallUsage,
  type ParamsOf,
  type ResultOf,
  type RetainedAttachmentRef,
  type SessionEvent,
  type SessionObservation,
} from "@ashe-agent/protocol"
import { configuredApiToken, type CliInputs } from "./config.ts"

export interface ActionExecuteParams {
  readonly actionId: string
  readonly sessionId: string
  readonly name: string
  readonly arguments: unknown
}

export interface ActionCancelParams {
  readonly actionId: string
  readonly sessionId: string
  readonly reason: string
}

export interface ClientHandlers {
  readonly onEvent?: (event: SessionEvent) => void
  readonly onAction?: (action: ActionExecuteParams) => void
  readonly onActionCancel?: (notice: ActionCancelParams) => void
  readonly onClose?: (code: number, reason: string) => void
}

export class RpcError extends Error {
  constructor(
    readonly rpcCode: number,
    message: string,
  ) {
    super(message)
  }
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly method: string
}

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".html": "text/html",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
}

export const guessMediaType = (path: string): string => MEDIA_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream"

/** Resolves the configured API token for `serverUrl`. */
export const resolveAuthToken = async (inputs: CliInputs, serverUrl: string): Promise<string> => {
  const apiToken = configuredApiToken(inputs)
  if (apiToken !== null) return apiToken
  throw new Error(
    `no API token configured for ${serverUrl}; pass --token-file <path> (created with \`ashe-agent token create\`)`,
  )
}

/** Typed WebSocket JSON-RPC v2 client for one `aa` invocation. */
export class AsheClient {
  private ws: WebSocket | null = null
  private nextId = 1
  private readonly pending = new Map<number, PendingRpc>()
  private closedByCaller = false

  constructor(
    readonly wsUrl: string,
    private readonly handlers: ClientHandlers = {},
  ) {}

  get connected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN
  }

  async connect(token: string, actions: ReadonlyArray<string> = []): Promise<ResultOf<"auth.authenticate">> {
    this.closedByCaller = false
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl)
      this.ws = ws
      let opened = false
      const timer = setTimeout(() => {
        if (!opened) {
          try {
            ws.close()
          } catch {}
          reject(new Error(`WebSocket connect timeout: ${this.wsUrl}`))
        }
      }, 15_000)

      ws.addEventListener("open", () => {
        opened = true
        clearTimeout(timer)
        resolve()
      })
      ws.addEventListener("message", (ev) => {
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(String(ev.data)) as Record<string, unknown>
        } catch {
          return
        }
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id)
          if (entry === undefined) return
          clearTimeout(entry.timer)
          this.pending.delete(msg.id)
          const err = msg.error as { code?: number; message?: string } | undefined
          if (err !== undefined) entry.reject(new RpcError(err.code ?? -1, err.message ?? "RPC error"))
          else entry.resolve(msg.result)
          return
        }
        if (msg.method === "session.event" && msg.params !== undefined) {
          this.handlers.onEvent?.(msg.params as SessionEvent)
          return
        }
        if (msg.method === "action.execute" && msg.params !== undefined) {
          this.handlers.onAction?.(msg.params as ActionExecuteParams)
          return
        }
        if (msg.method === "action.cancel" && msg.params !== undefined) {
          this.handlers.onActionCancel?.(msg.params as ActionCancelParams)
        }
      })
      ws.addEventListener("error", () => {
        if (!opened) {
          clearTimeout(timer)
          reject(new Error(`WebSocket connect error: ${this.wsUrl}`))
        }
      })
      ws.addEventListener("close", (ev) => {
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer)
          entry.reject(new Error(`WebSocket closed during ${entry.method} (${ev.code})`))
          this.pending.delete(id)
        }
        this.ws = null
        if (!this.closedByCaller) this.handlers.onClose?.(ev.code, ev.reason)
      })
    })

    const auth = await this.rpc("auth.authenticate", { token, protocolVersion: PROTOCOL_VERSION })
    if (actions.length > 0) {
      await this.rpc("client.setActions", { actions: [...actions] })
    }
    return auth
  }

  async rpc<M extends MethodName>(method: M, params: ParamsOf<M>, timeoutMs = 60_000): Promise<ResultOf<M>> {
    return (await this.rawRpc(method, params, timeoutMs)) as ResultOf<M>
  }

  async rawRpc(method: string, params?: unknown, timeoutMs = 60_000): Promise<unknown> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`WebSocket not connected for ${method}`)
    }
    const id = this.nextId++
    const payload: Record<string, unknown> = { jsonrpc: "2.0", id, method }
    if (params !== undefined) payload.params = params
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`RPC timeout (${timeoutMs}ms): ${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, method })
      this.ws!.send(JSON.stringify(payload))
    })
  }

  close() {
    this.closedByCaller = true
    if (this.ws !== null) {
      try {
        this.ws.close(1000, "client close")
      } catch {}
      this.ws = null
    }
  }
}

const UPLOAD_CHUNK_BYTES = 512 * 1024

/** Uploads raw bytes through the resumable upload protocol and returns a retained attachment ref. */
export const uploadAttachmentBytes = async (
  client: AsheClient,
  draftId: string,
  attachment: { readonly fileName: string; readonly mediaType: string; readonly bytes: Uint8Array },
): Promise<RetainedAttachmentRef> => {
  const buf = Buffer.from(attachment.bytes.buffer, attachment.bytes.byteOffset, attachment.bytes.byteLength)
  const digest = createHash("sha256").update(buf).digest("hex")
  let upload = (
    await client.rpc("upload.create", {
      draftId,
      name: attachment.fileName,
      mediaType: attachment.mediaType,
      size: buf.byteLength,
    })
  ).upload
  for (let offset = 0; offset < buf.byteLength; offset += UPLOAD_CHUNK_BYTES) {
    const chunk = buf.subarray(offset, Math.min(buf.byteLength, offset + UPLOAD_CHUNK_BYTES))
    upload = (
      await client.rpc("upload.append", {
        uploadId: upload.uploadId,
        offset,
        data: chunk.toString("base64"),
      })
    ).upload
  }
  upload = (
    await client.rpc("upload.finalize", {
      uploadId: upload.uploadId,
      size: buf.byteLength,
      digest,
    })
  ).upload
  if (upload.attachmentId === undefined || upload.contentId === undefined) {
    throw new Error(`upload.finalize for ${attachment.fileName} did not return a retained attachment identity`)
  }
  return {
    attachmentId: upload.attachmentId,
    contentId: upload.contentId,
    representationId: upload.contentId,
    name: upload.filename,
    mediaType: upload.mediaType,
    digest,
  }
}

/** Uploads a local file through the resumable upload protocol and returns its retained attachment ref. */
export const uploadLocalFile = async (
  client: AsheClient,
  draftId: string,
  filePath: string,
): Promise<RetainedAttachmentRef> =>
  uploadAttachmentBytes(client, draftId, {
    fileName: basename(filePath),
    mediaType: guessMediaType(filePath),
    bytes: readFileSync(filePath),
  })

/** Whether a session still has running turns, active context workflows, queued inputs, or pending actions. */
export const isSessionActive = (obs: SessionObservation): boolean =>
  obs.execution.activity === "working" ||
  obs.execution.activeWorkflow !== "none" ||
  obs.pending.length > 0 ||
  obs.pendingActions.length > 0

/** Fetches all paginated checkpoint window snapshots and their provider usage records. */
export const fetchSnapshotsAndUsage = async (
  client: AsheClient,
  sessionId: string,
  opts: { readonly includeSamples?: boolean } = {},
) => {
  const snapshots: Array<CheckpointWindowSnapshotSummary> = []
  let cursor: string | undefined
  for (;;) {
    const page = await client.rpc("diagnostics.checkpointWindows.snapshots", {
      sessionId,
      limit: 200,
      ...(cursor === undefined ? {} : { cursor }),
    })
    snapshots.push(...page.items)
    if (page.nextCursor === null) break
    cursor = page.nextCursor
  }

  const usageByCallId: Record<string, ModelCallUsage> = {}
  for (let i = 0; i < snapshots.length; i += 100) {
    const ids = snapshots.slice(i, i + 100).map((s) => s.modelCallId)
    if (ids.length === 0) continue
    const res = await client.rpc("diagnostics.modelCalls.usage", { sessionId, modelCallIds: ids })
    for (const u of res.usage) usageByCallId[u.modelCallId] = u
  }

  const sampledSnapshots: Array<{
    readonly win: number
    readonly snapshotId: string
    readonly modelCallId: string
    readonly itemCount: number
    readonly estimated: number
    readonly providerInput: number
  }> = []
  if (opts.includeSamples === true) {
    const byWin = new Map<number, Array<CheckpointWindowSnapshotSummary>>()
    for (const s of snapshots) {
      if (s.toolCount === 0) continue
      const list = byWin.get(s.checkpointWindowPosition) ?? []
      list.push(s)
      byWin.set(s.checkpointWindowPosition, list)
    }
    for (const [win, list] of byWin) {
      const sorted = [...list].sort((a, b) => a.committedAt - b.committedAt)
      const picks =
        sorted.length <= 2
          ? sorted
          : [sorted[0]!, sorted[Math.floor(sorted.length / 2)]!, sorted[sorted.length - 1]!]
      for (const s of picks) {
        try {
          const full = await client.rpc("diagnostics.checkpointWindows.snapshot", { sessionId, snapshotId: s.id })
          const est = full.snapshot.measurement.knownSubtotal
          const prov = usageByCallId[s.modelCallId]?.providerUsage?.inputTokens
          if (typeof est === "number" && typeof prov === "number" && prov > 0) {
            sampledSnapshots.push({
              win,
              snapshotId: s.id,
              modelCallId: s.modelCallId,
              itemCount: s.itemCount,
              estimated: est,
              providerInput: prov,
            })
          }
        } catch {
          // Best-effort calibration sampling
        }
      }
    }
  }

  return { snapshots, usageByCallId, sampledSnapshots }
}
