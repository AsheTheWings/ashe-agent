import { createHash, randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { basename, extname } from "node:path"
import {
  PASSWORD_SIGN_IN_PATH,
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
import {
  configuredApiToken,
  deriveHttpBase,
  deriveOrigin,
  loadStoredAuth,
  saveStoredAuth,
  type CliInputs,
  type StoredAuth,
} from "./config.ts"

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

const base64url = (buf: Buffer): string =>
  buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")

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

/** Sends a single JSON-RPC call over a fresh WebSocket (used for auth.exchange and auth.refresh). */
export const wsSingleRpc = async <M extends MethodName>(
  wsUrl: string,
  method: M,
  params: ParamsOf<M>,
  timeoutMs = 15_000,
): Promise<ResultOf<M>> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    const timer = setTimeout(() => {
      try {
        ws.close()
      } catch {}
      done(() => reject(new Error(`WebSocket timeout for ${method}`)))
    }, timeoutMs)

    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }))
    })
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as { result?: ResultOf<M>; error?: { code: number; message: string } }
        ws.close()
        if (msg.error !== undefined) done(() => reject(new RpcError(msg.error!.code, msg.error!.message)))
        else done(() => resolve(msg.result as ResultOf<M>))
      } catch (err) {
        ws.close()
        done(() => reject(err instanceof Error ? err : new Error(String(err))))
      }
    })
    ws.addEventListener("error", () => {
      done(() => reject(new Error(`WebSocket error for ${method}`)))
    })
    ws.addEventListener("close", (ev) => {
      done(() => reject(new Error(`WebSocket closed (${ev.code}): ${ev.reason}`)))
    })
  })

/** Exchanges a development password over PKCE for access and refresh tokens. */
export const exchangeDevPassword = async (wsUrl: string, origin: string, password: string): Promise<StoredAuth> => {
  const verifier = base64url(randomBytes(32))
  const challenge = base64url(createHash("sha256").update(verifier).digest())
  const httpBase = deriveHttpBase(wsUrl)
  const res = await fetch(`${httpBase}${PASSWORD_SIGN_IN_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ origin, challenge, password }),
  })
  if (!res.ok) {
    throw new Error(`password exchange failed: HTTP ${res.status} ${await res.text()}`)
  }
  const body = (await res.json()) as { signIn?: string }
  if (!body.signIn) throw new Error("password exchange returned empty signIn code")
  const tokens = await wsSingleRpc(wsUrl, "auth.exchange", {
    code: body.signIn,
    verifier,
    protocolVersion: PROTOCOL_VERSION,
  })
  return {
    serverUrl: wsUrl,
    accessToken: tokens.accessToken,
    accessTokenExpiresAt: tokens.accessTokenExpiresAt,
    refreshToken: tokens.refreshToken,
    refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
    principal: tokens.principal,
  }
}

/** Resolves a bearer token for `serverUrl`: API token file first, else stored dev-login credentials (auto-refreshed). */
export const resolveAuthToken = async (inputs: CliInputs, serverUrl: string): Promise<string> => {
  const apiToken = configuredApiToken(inputs)
  if (apiToken !== null) return apiToken
  const stored = loadStoredAuth(inputs.cliStateDir, serverUrl)
  if (stored === null) {
    throw new Error(
      `no credentials configured for ${serverUrl}; pass --token-file <path> (from \`ashe-agent token create\`) or run \`aa login --password-file <path>\``,
    )
  }
  if (stored.accessTokenExpiresAt - Date.now() < 180_000) {
    const refreshed = await wsSingleRpc(serverUrl, "auth.refresh", {
      refreshToken: stored.refreshToken,
      protocolVersion: PROTOCOL_VERSION,
    })
    const updated: StoredAuth = {
      serverUrl,
      accessToken: refreshed.accessToken,
      accessTokenExpiresAt: refreshed.accessTokenExpiresAt,
      refreshToken: refreshed.refreshToken,
      refreshTokenExpiresAt: refreshed.refreshTokenExpiresAt,
      principal: refreshed.principal,
    }
    saveStoredAuth(inputs.cliStateDir, updated)
    return updated.accessToken
  }
  return stored.accessToken
}

/** Typed WebSocket JSON-RPC v1 client for one `aa` invocation. */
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
    const page = await client.rpc("session.checkpointWindows.snapshots", {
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
    const res = await client.rpc("session.modelCalls.usage", { sessionId, modelCallIds: ids })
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
          const full = await client.rpc("session.checkpointWindows.snapshot", { sessionId, snapshotId: s.id })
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

/** Authenticates a development-password login and persists tokens in `cliStateDir`. */
export const performDevLogin = async (inputs: CliInputs, serverUrl: string, password: string): Promise<StoredAuth> => {
  const origin = deriveOrigin(serverUrl, inputs.cliOrigin)
  const auth = await exchangeDevPassword(serverUrl, origin, password)
  saveStoredAuth(inputs.cliStateDir, auth)
  return auth
}
