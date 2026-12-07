/**
 * The session client: connection, authentication, and session state for
 * any user interface, held in a `zustand/vanilla` store.
 */
import { sha256 } from "@noble/hashes/sha2.js"
import {
  AUTH_METHODS_PATH,
  ErrorCode,
  PASSWORD_SIGN_IN_PATH,
  PERMISSION_ACTION,
  PermissionActionArgs,
  QUESTIONS_ACTION,
  QuestionsActionArgs,
  PROTOCOL_VERSION,
  STAGED_UPLOAD_CONTENT_PATH,
  type ApprovalGrant,
  type InputMode,
  type InputReceipt,
  type PathCompletionResult,
  type SessionObservation,
  type SessionTitleView,
  type SemanticEntry,
  type SemanticPageEntry,
  type StagePathResult,
  type Turn,
  type CheckpointWindowSnapshot,
  type CheckpointWindowSnapshotSummary,
  type CheckpointWindowSummary,
  type ModelCallUsage,
  type SessionTimelines,
  type HistoryOperationResult,
  type MethodName,
  type Model,
  type ParamsOf,
  type PermissionAnswer,
  type ResultOf,
  type RetainedAttachmentRef,
  type SelectionPatch,
  type Sender,
  type SessionEvent,
  type SessionSummary,
  type Title,
} from "@ashe-agent/protocol"
import {
  WEB_ARTIFACTS_PATH,
  WEB_SESSIONS_PATH,
  webArtifactBundlePath,
  type ArtifactCommandResult,
  type ArtifactDetail,
  type ArtifactSummary,
  type SessionWindowState,
  type SessionWindowTarget,
} from "@ashe-agent/web-shared/artifacts"
import type {
  WebArtifactLinked,
  WebArtifactStateUpdated,
  WebArtifactUnlinked,
  WebArtifactUpdated,
  WebWindowUpdated,
} from "@ashe-agent/web-shared/web-state"
import { Schema } from "effect"
import { createStore, type StoreApi } from "zustand/vanilla"
import { Connection, ConnectionClosed, ProtocolError } from "./connection.ts"
import type { SessionClientPorts } from "./ports.ts"
import { applyEvent, applyEvents, emptyProjection, seedProjectionFromSummary, type SessionProjection } from "./projection.ts"

export type ConnectionStatus = "signedOut" | "connecting" | "connected" | "reconnecting"

export type SemanticSessionState = {
  readonly revision: string
  readonly turns: ReadonlyArray<Turn>
  readonly entries: ReadonlyArray<SemanticPageEntry>
  readonly checkpointWindows: ReadonlyArray<CheckpointWindowSummary>
  readonly checkpointWindowSnapshots: ReadonlyArray<CheckpointWindowSnapshotSummary>
  readonly latestCheckpointWindowSnapshotId: string | null
  readonly olderEntriesCursor: string | null
  readonly loadingOlderEntries: boolean
}

export type ArtifactRuntimeState = {
  readonly state: unknown
  readonly stateVersion: number
  readonly updatedAt: number
}

export type MountedArtifactCommandHandler = (
  command: string,
  args: unknown,
) => Promise<ArtifactCommandResult>

export type MountedArtifactHostBridge = (
  sessionId: string,
  artifactId: string,
  execute: MountedArtifactCommandHandler,
) => () => void

export type WebArtifactSyncMessage =
  | WebArtifactLinked
  | WebArtifactUnlinked
  | WebArtifactUpdated
  | WebArtifactStateUpdated
  | WebWindowUpdated

/**
 * Applies a `SessionWindowState` update only when its revision strictly exceeds
 * the currently observed revision (preventing stale events or older RPC responses
 * from reverting newer Secondary Window state).
 */
export const applySessionWindowUpdate = (
  current: SessionWindowState | undefined,
  incoming: SessionWindowState,
): SessionWindowState => {
  if (current !== undefined && incoming.revision <= current.revision) return current
  return incoming
}

export type ClientState = {
  readonly status: ConnectionStatus
  /** True while resuming a stored session or completing a sign-in callback before authentication settles. */
  readonly restoring: boolean
  /** The configured server's WebSocket URL. */
  readonly serverUrl: string
  readonly principal: Sender | null
  /** The last failure to show the user, cleared by the next success. */
  readonly error: string | null
  readonly models: ReadonlyArray<Model>
  readonly defaultModel: string | null
  readonly titles: ReadonlyArray<Title>
  readonly defaultTitle: string | null
  readonly sessions: ReadonlyArray<SessionSummary>
  readonly sessionsLoaded: boolean
  readonly activeSessionId: string | null
  /** Selection changes this client will submit with the next input, retry, or rewind. */
  readonly requestedSelections: Readonly<Record<string, SelectionPatch>>
  readonly projections: Readonly<Record<string, SessionProjection>>
  readonly observations: Readonly<Record<string, SessionObservation>>
  readonly semantic: Readonly<Record<string, SemanticSessionState>>
  readonly timelines: Readonly<Record<string, SessionTimelines>>
  readonly titleViews: Readonly<Record<string, SessionTitleView>>
  /** Linked interactive app artifacts per session, ordered newest updated first. */
  readonly artifactsBySession: Readonly<Record<string, ReadonlyArray<ArtifactSummary>>>
  /** Latest summary metadata for known interactive artifacts keyed by artifact id. */
  readonly artifactsById: Readonly<Record<string, ArtifactSummary>>
  /** Latest durable JSON state for hydrated or updated interactive artifacts. */
  readonly artifactStatesById: Readonly<Record<string, ArtifactRuntimeState>>
  /** Authoritative synced Secondary Window state per session. */
  readonly windowStates: Readonly<Record<string, SessionWindowState>>
  /** Question set and permission request ids whose live action this connection owns. */
  readonly owned: { readonly questions: ReadonlyArray<string>; readonly permissions: ReadonlyArray<string> }
}

export const storageKeys = {
  refreshToken: (serverUrl: string) => `ashe-agent.refreshToken:${serverUrl}`,
  verifier: "ashe-agent.signInVerifier",
  signInServer: "ashe-agent.signInServer",
} as const

/** How long before the access token expires the client refreshes it. */
export const REFRESH_MARGIN_MS = 60_000
/** An access token closer than this to expiry is not used to authenticate. */
const ACCESS_TOKEN_MIN_LIFE_MS = 10_000
const RECONNECT_FIRST_DELAY_MS = 1_000
const RECONNECT_MAX_DELAY_MS = 30_000
const REFRESH_RETRY_DELAY_MS = 10_000
const REFRESH_LOCK = "ashe-agent.refresh"

type Tokens = ResultOf<"auth.exchange">
type SignInExchange = { readonly code: string; readonly verifier: string }
type PendingAction = {
  readonly actionId: string
  readonly sessionId: string
  readonly name: string
  readonly subjectId: string
}

/** Upload chunk size (512 KiB), well within the harness 1 MiB chunk limit. */
export const UPLOAD_CHUNK_BYTES = 512 * 1024

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
const base64 = (bytes: Uint8Array) => {
  if (bytes.byteLength <= 16_384) return btoa(String.fromCharCode(...bytes))
  const parts: Array<string> = []
  for (let offset = 0; offset < bytes.byteLength; offset += 16_384) {
    parts.push(String.fromCharCode(...bytes.subarray(offset, Math.min(bytes.byteLength, offset + 16_384))))
  }
  return btoa(parts.join(""))
}
const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")
const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.subtle?.digest === "function") {
    try {
      const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes as BufferSource)
      return hex(new Uint8Array(digest))
    } catch {
      // Fall back to synchronous implementation in environments where SubtleCrypto rejects non-secure contexts.
    }
  }
  return hex(sha256(bytes))
}

type AccessToken = { readonly token: string; readonly expiresAt: number }

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Merges a requested patch into accumulated local changes, distinguishing omission from explicit null. */
export const mergeSelectionPatch = (
  current: SelectionPatch | undefined,
  patch: SelectionPatch,
): SelectionPatch => {
  const title = Object.hasOwn(patch, "title") ? patch.title : current?.title
  let model: { id?: string | null; temperature?: number | null; reasoningEffort?: string | null } | undefined =
    current?.model === undefined ? undefined : { ...current.model }
  if (patch.model !== undefined) {
    model ??= {}
    if (Object.hasOwn(patch.model, "id")) model.id = patch.model.id!
    if (Object.hasOwn(patch.model, "temperature")) model.temperature = patch.model.temperature!
    if (Object.hasOwn(patch.model, "reasoningEffort")) {
      model.reasoningEffort = patch.model.reasoningEffort!
    }
  }
  const hasWindow = Object.hasOwn(patch, "maxCheckpointWindowSize")
  const maxCheckpointWindowSize = hasWindow
    ? patch.maxCheckpointWindowSize
    : current?.maxCheckpointWindowSize
  return {
    ...(title === undefined ? {} : { title }),
    ...(model === undefined ? {} : { model }),
    ...(maxCheckpointWindowSize === undefined ? {} : { maxCheckpointWindowSize }),
  }
}

const MAX_MEDIA_CACHE_ENTRIES = 64
const MAX_PRELOAD_IMAGES = 24

/** Returns true for image media types safe to render directly in an <img> element. */
export const isDisplayableImage = (mediaType: string): boolean => /^image\/(png|jpeg|webp|gif)$/.test(mediaType)

export type MediaRef = {
  readonly contentId: string
  readonly referenceId: string
  readonly mediaType: string
}

/** Tokens that arrived after a sign-in or sign-out began a new generation; they are dropped unstored. */
class Superseded extends Error {
  constructor() {
    super("superseded by a later sign-in or sign-out")
    this.name = "Superseded"
  }
}

export class SessionClient {
  readonly store: StoreApi<ClientState>
  private readonly ports: SessionClientPorts
  private connection: Connection | null = null
  private access: AccessToken | null = null
  private refreshTimer: unknown = null
  /** The connection of a refresh in progress, if any. */
  private side: Connection | null = null
  private reconnectTimer: unknown = null
  private reconnectDelay = RECONNECT_FIRST_DELAY_MS
  /** Live actions assigned to this connection, keyed by their session, name, and subject. */
  private readonly pendingActions = new Map<string, PendingAction>()
  private readonly unreconciledQuestions = new Map<string, PendingAction>()
  /** Monotonic counter per session so superseded semantic reloads never overwrite newer state. */
  private readonly semanticReloadSeq = new Map<string, number>()
  private readonly semanticResetSeq = new Map<string, number>()
  private readonly semanticNeedsFullReload = new Set<string>()
  private readonly semanticRewindEpoch = new Map<string, number>()
  private readonly observeInFlight = new Set<string>()
  private readonly observePending = new Set<string>()
  private readonly semanticRefreshInFlight = new Set<string>()
  private readonly semanticRefreshPending = new Set<string>()
  private readonly timelinesInFlight = new Set<string>()
  private readonly timelinesPending = new Set<string>()
  private readonly timelinesScheduled = new Set<string>()
  private readonly timelinesSeq = new Map<string, number>()
  private readonly titleViewInFlight = new Set<string>()
  private readonly titleViewPending = new Map<string, string | undefined>()
  private readonly titleViewScheduled = new Map<string, string | undefined>()
  private readonly titleViewSeq = new Map<string, number>()
  private readonly artifactsSeq = new Map<string, number>()
  private readonly windowSeq = new Map<string, number>()
  private serverSupportedActions: ReadonlyArray<string> = []
  private advertisedActionsKey: string | null = null
  private mountedArtifactHostBridge: MountedArtifactHostBridge | null = null
  private mountedArtifactHosts: Array<{
    readonly sessionId: string
    readonly artifactId: string
    readonly execute: MountedArtifactCommandHandler
    bridgeCleanup: (() => void) | null
  }> = []
  /** Bounded in-memory cache of compiled artifact module bytes keyed by `${artifactId}:${revision}`. */
  private readonly artifactBundleCache = new Map<string, Uint8Array>()
  private readonly artifactBundleInFlight = new Map<string, Promise<Uint8Array>>()
  private readonly pendingDeltas: Array<SessionEvent> = []
  private cancelDeltaFrame: (() => void) | null = null
  /** Session-scoped LRU object URL cache for retained media previews. */
  private readonly mediaUrlCache = new Map<string, string>()
  private readonly mediaInFlight = new Map<string, Promise<string>>()
  private readonly decodedMediaUrls = new Set<string>()
  /** Session-scoped bounded LRU blob cache so repeated PDF/document opens avoid refetching. */
  private readonly contentBlobCache = new Map<string, Blob>()
  private readonly contentBlobInFlight = new Map<string, Promise<Blob>>()
  private contentBlobBytes = 0
  /** Bumped on sign-in and sign-out, so work of an earlier connection ends quietly. */
  private generation = 0

  constructor(ports: SessionClientPorts) {
    this.ports = ports
    this.store = createStore<ClientState>()(() => ({
      status: "signedOut",
      restoring: false,
      serverUrl: ports.serverUrl,
      principal: null,
      error: null,
      models: [],
      defaultModel: null,
      titles: [],
      defaultTitle: null,
      sessions: [],
      sessionsLoaded: false,
      activeSessionId: null,
      requestedSelections: {},
      projections: {},
      observations: {},
      semantic: {},
      timelines: {},
      titleViews: {},
      artifactsBySession: {},
      artifactsById: {},
      artifactStatesById: {},
      windowStates: {},
      owned: { questions: [], permissions: [] },
    }))
  }

  private get state() {
    return this.store.getState()
  }

  private set(partial: Partial<ClientState>) {
    this.store.setState(partial)
  }

  /** Connects with the stored refresh token only when it belongs to the configured server. */
  resume() {
    if (this.completeSignIn()) return
    const url = this.state.serverUrl
    if (this.ports.storage.getItem(storageKeys.refreshToken(url)) === null) return
    this.set({ restoring: true })
    this.connect(url, ++this.generation, null)
  }

  /** Starts GitHub sign-in with a verifier held by this browser tab. */
  async signIn(): Promise<void> {
    try {
      const serverUrl = this.state.serverUrl
      const start = new URL(serverUrl)
      start.protocol = start.protocol === "ws:" ? "http:" : "https:"
      start.pathname = "/v1/auth/github/start"
      start.search = ""
      start.hash = ""
      const verifier = base64url(this.ports.signIn.randomBytes())
      start.searchParams.set("origin", this.ports.signIn.origin)
      start.searchParams.set("challenge", base64url(sha256(new TextEncoder().encode(verifier))))
      this.ports.signIn.storage.setItem(storageKeys.verifier, verifier)
      this.ports.signIn.storage.setItem(storageKeys.signInServer, serverUrl)
      this.set({ error: null })
      this.ports.signIn.navigate(start.href)
    } catch (error) {
      this.set({ error: messageOf(error) })
    }
  }

  /** Queries which sign-in methods the configured server accepts. */
  async authMethods(): Promise<{ readonly github: boolean; readonly password: boolean }> {
    try {
      const endpoint = new URL(this.state.serverUrl)
      endpoint.protocol = endpoint.protocol === "ws:" ? "http:" : "https:"
      endpoint.pathname = AUTH_METHODS_PATH
      endpoint.search = ""
      endpoint.hash = ""
      const response = await fetch(endpoint.href, { method: "GET" })
      if (!response.ok) return { github: true, password: false }
      const body = (await response.json()) as { github?: unknown; password?: unknown }
      return {
        github: typeof body.github === "boolean" ? body.github : true,
        password: typeof body.password === "boolean" ? body.password : false,
      }
    } catch {
      return { github: true, password: false }
    }
  }

  /** Signs in with the server's development password, then connects with the spent code. */
  async signInWithPassword(password: string): Promise<void> {
    this.disconnect()
    const generation = ++this.generation
    this.set({ status: "connecting", restoring: false, error: null })
    try {
      const serverUrl = this.state.serverUrl
      const endpoint = new URL(serverUrl)
      endpoint.protocol = endpoint.protocol === "ws:" ? "http:" : "https:"
      endpoint.pathname = PASSWORD_SIGN_IN_PATH
      endpoint.search = ""
      endpoint.hash = ""
      const verifier = base64url(this.ports.signIn.randomBytes())
      const response = await fetch(endpoint.href, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          origin: this.ports.signIn.origin,
          challenge: base64url(sha256(new TextEncoder().encode(verifier))),
          password,
        }),
      })
      if (this.generation !== generation) return
      if (!response.ok) {
        this.set({
          status: "signedOut",
          error:
            response.status === 401
              ? "Incorrect password. Try again."
              : response.status === 429
                ? "Too many attempts. Try again in a minute."
                : response.status === 404
                  ? "Password sign-in is unavailable on this server."
                  : "Password sign-in failed. Try again.",
        })
        return
      }
      let body: unknown
      try {
        body = await response.json()
      } catch {
        if (this.generation !== generation) return
        this.set({ status: "signedOut", error: "Password sign-in failed. Try again." })
        return
      }
      if (this.generation !== generation) return
      const signIn = typeof body === "object" && body !== null ? (body as { signIn?: unknown }).signIn : undefined
      if (typeof signIn !== "string" || signIn === "") {
        this.set({ status: "signedOut", error: "Password sign-in failed. Try again." })
        return
      }
      void this.connect(serverUrl, generation, { code: signIn, verifier })
    } catch (error) {
      if (this.generation !== generation) return
      this.set({ status: "signedOut", error: messageOf(error) })
    }
  }

  /** Removes a callback's fragment before opening any connection. */
  private completeSignIn(): boolean {
    const fragment = new URLSearchParams(this.ports.signIn.fragment().replace(/^#/, ""))
    if (!fragment.has("signIn") && !fragment.has("signInError")) return false
    this.ports.signIn.clearFragment()
    const storage = this.ports.signIn.storage
    const verifier = storage.getItem(storageKeys.verifier)
    const serverUrl = storage.getItem(storageKeys.signInServer)
    storage.removeItem(storageKeys.verifier)
    storage.removeItem(storageKeys.signInServer)
    const error = fragment.get("signInError")
    if (error !== null) {
      const messages: Record<string, string> = {
        denied: "GitHub sign-in was denied. Try again when you are ready.",
        not_owner: "This GitHub account is not the server's owner.",
        github_failed: "GitHub sign-in failed. Please try again.",
      }
      this.set({ error: messages[error] ?? "Sign-in failed. Please try again." })
      return true
    }
    if (!verifier || !serverUrl || serverUrl !== this.state.serverUrl) {
      this.set({ error: "This tab has no pending sign-in. Start again with Continue with GitHub." })
      return true
    }
    this.disconnect()
    this.set({ error: null, restoring: true })
    void this.connect(serverUrl, ++this.generation, { code: fragment.get("signIn")!, verifier })
    return true
  }

  /** Signs out on this browser: forgets the tokens and closes the connection. */
  signOut() {
    this.disconnect()
    this.clearMediaCache()
    this.ports.storage.removeItem(storageKeys.refreshToken(this.state.serverUrl))
    this.set({
      status: "signedOut",
      restoring: false,
      principal: null,
      models: [],
      defaultModel: null,
      titles: [],
      defaultTitle: null,
      activeSessionId: null,
      projections: {},
      observations: {},
      semantic: {},
      timelines: {},
      titleViews: {},
      artifactsBySession: {},
      artifactsById: {},
      artifactStatesById: {},
      windowStates: {},
      sessions: [],
      sessionsLoaded: false,
      requestedSelections: {},
      owned: { questions: [], permissions: [] },
    })
  }

  private disconnect() {
    this.generation++
    this.ports.clearTimer(this.refreshTimer)
    this.ports.clearTimer(this.reconnectTimer)
    this.refreshTimer = null
    this.reconnectTimer = null
    this.cancelDeltaFrame?.()
    this.cancelDeltaFrame = null
    this.pendingDeltas.length = 0
    this.access = null
    this.pendingActions.clear()
    this.serverSupportedActions = []
    this.advertisedActionsKey = null
    this.set({ owned: { questions: [], permissions: [] } })
    const connection = this.connection
    this.connection = null
    connection?.close()
    const side = this.side
    this.side = null
    side?.close()
  }

  private async connect(url: string, generation: number, exchange: SignInExchange | null): Promise<void> {
    const current = () => generation === this.generation
    let authenticated = false
    this.set({ status: this.state.principal === null ? "connecting" : "reconnecting" })
    const connection = new Connection(url, this.ports, {
      onEvent: (event) => {
        if (current()) this.apply(event)
      },
      onActionExecute: (action) => {
        if (current()) this.receiveAction(action)
      },
      onActionCancel: (action) => {
        if (current()) this.cancelAction(action.actionId)
      },
      onClose: () => {
        // A sign-in that fails reports it; every other dropped connection reconnects.
        if (current() && this.connection === connection && (authenticated || exchange === null)) this.lost()
      },
    })
    this.connection = connection
    let principal: Sender
    try {
      principal = await this.authenticate(connection, exchange, generation)
    } catch (error) {
      if (!current()) return
      if (error instanceof ConnectionClosed && exchange === null) return
      const signedOut = error instanceof ProtocolError && error.code === ErrorCode.authenticationFailed
      if (signedOut) this.signOut()
      else this.disconnect()
      const message = error instanceof ConnectionClosed ? `could not connect to ${url}` : messageOf(error)
      this.set({ status: "signedOut", restoring: false, principal: null, error: message })
      return
    }
    if (!current()) return
    authenticated = true
    this.reconnectDelay = RECONNECT_FIRST_DELAY_MS
    try {
      await this.load(connection, principal, current)
    } catch (error) {
      if (!current() || error instanceof ConnectionClosed) return
      this.set({ restoring: false, error: messageOf(error) })
      connection.close()
    }
  }

  /** Authenticates a new connection with a sign-in code, an access token, or a refresh token. */
  private async authenticate(connection: Connection, exchange: SignInExchange | null, generation: number): Promise<Sender> {
    const protocolVersion = PROTOCOL_VERSION
    if (exchange !== null) {
      return this.accept(await connection.request("auth.exchange", { ...exchange, protocolVersion }), generation)
    }
    const access = this.access
    if (access !== null && access.expiresAt - this.ports.now() > ACCESS_TOKEN_MIN_LIFE_MS) {
      const { principal } = await connection.request("auth.authenticate", { token: access.token, protocolVersion })
      return principal
    }
    return await this.refreshOn(connection, generation)
  }

  /** Exchanges the stored refresh token on `connection`, holding the refresh lock throughout. */
  private refreshOn(connection: Connection, generation: number): Promise<Sender> {
    return this.ports.withLock(REFRESH_LOCK, async () => {
      // Read inside the lock: another page may have just exchanged the token it held.
      const refreshToken = this.ports.storage.getItem(storageKeys.refreshToken(this.state.serverUrl))
      if (refreshToken === null) {
        throw new ProtocolError({ code: ErrorCode.authenticationFailed, message: "signed out" })
      }
      const tokens = await connection.request("auth.refresh", { refreshToken, protocolVersion: PROTOCOL_VERSION })
      return this.accept(tokens, generation)
    })
  }

  /** Stores the tokens of `generation`, unless a sign-in or sign-out has begun another since. */
  private accept(tokens: Tokens, generation: number): Sender {
    if (generation !== this.generation) throw new Superseded()
    this.ports.storage.setItem(storageKeys.refreshToken(this.state.serverUrl), tokens.refreshToken)
    this.access = { token: tokens.accessToken, expiresAt: tokens.accessTokenExpiresAt }
    this.scheduleRefresh(tokens.accessTokenExpiresAt - REFRESH_MARGIN_MS - this.ports.now())
    return tokens.principal
  }

  private scheduleRefresh(delayMs: number) {
    this.ports.clearTimer(this.refreshTimer)
    const generation = this.generation
    this.refreshTimer = this.ports.setTimer(() => {
      if (generation === this.generation) void this.refresh(generation)
    }, Math.max(0, delayMs))
  }

  /** Refreshes the tokens on a connection of its own, which closes once it has them. */
  private async refresh(generation: number) {
    const url = this.state.serverUrl
    const side = new Connection(url, this.ports, {
      onEvent: () => {},
      onActionExecute: () => {},
      onActionCancel: () => {},
      onClose: () => {},
    })
    this.side = side
    try {
      await this.refreshOn(side, generation)
    } catch (error) {
      if (generation !== this.generation) return
      if (error instanceof ProtocolError && error.code === ErrorCode.authenticationFailed) {
        this.signOut()
        this.set({ error: "the session expired; sign in again" })
        return
      }
      if (error instanceof Error && (error.message.includes("Web Locks") || error.name === "AbortError" || error.name === "SecurityError")) {
        this.set({ error: "secure browser coordination is unavailable; sign in again in a secure context" })
        return
      }
      this.scheduleRefresh(REFRESH_RETRY_DELAY_MS)
    } finally {
      if (this.side === side) this.side = null
      side.close()
    }
  }

  /** The connection dropped: reconnect after a growing delay and resubscribe. */
  private lost() {
    this.flushPendingDeltas()
    this.connection = null
    this.pendingActions.clear()
    this.set({
      status: this.state.principal === null ? "connecting" : "reconnecting",
      owned: { questions: [], permissions: [] },
    })
    const url = this.state.serverUrl
    const generation = this.generation
    const delay = this.reconnectDelay
    this.reconnectDelay = Math.min(delay * 2, RECONNECT_MAX_DELAY_MS)
    this.reconnectTimer = this.ports.setTimer(() => {
      if (generation === this.generation) void this.connect(url, generation, null)
    }, delay)
  }

  /** Loads catalogs and sessions before marking connected, then registers actions and resubscribes. */
  private async load(connection: Connection, principal: Sender, current: () => boolean) {
    const [{ models, defaultModel }, { titles, defaultTitle }, { sessions }] = await Promise.all([
      connection.request("models.list", {}),
      connection.request("titles.list", {}),
      connection.request("session.list", {}),
    ])
    if (!current()) return
    this.set({
      status: "connected",
      restoring: false,
      principal,
      error: null,
      models,
      defaultModel: defaultModel ?? null,
      titles,
      defaultTitle: defaultTitle ?? null,
      sessions,
      sessionsLoaded: true,
    })
    const { actions } = await connection.request("actions.list", {})
    this.serverSupportedActions = actions.map((action) => action.name)
    this.advertisedActionsKey = null
    await this.syncAdvertisedActions(connection)
    const active = this.state.activeSessionId
    if (active !== null) {
      try {
        await this.subscribe(connection, active)
      } catch (error) {
        if (error instanceof ProtocolError) {
          if (this.state.activeSessionId === active) this.set({ activeSessionId: null })
          return
        }
        throw error
      }
    }
  }

  private async subscribe(
    connection: Connection,
    sessionId: string,
    options?: { readonly skipDeferredRefresh?: boolean },
  ) {
    this.flushPendingDeltas()
    const projection = this.state.projections[sessionId]
    const params =
      projection === undefined || projection.lastSeq === 0
        ? { sessionId, replay: "tail" as const }
        : { sessionId, afterSeq: projection.lastSeq, replay: "compact" as const }
    const { session, events } = await connection.request("session.subscribe", params)
    const sessions = [session, ...this.state.sessions.filter((known) => known.id !== session.id)].sort(
      (a, b) => b.createdAt - a.createdAt,
    )
    if (events !== undefined) {
      const seeded = seedProjectionFromSummary(this.state.projections[sessionId], session, { advanceLastSeq: false })
      const folded = events.length > 0 ? applyEvents(seeded, events) : seeded
      const nextProjection: SessionProjection = {
        ...folded,
        lastSeq: Math.max(folded.lastSeq, session.lastSeq),
      }
      this.set({
        sessions,
        projections: { ...this.state.projections, [sessionId]: nextProjection },
      })
    } else {
      this.set({ sessions })
    }
    if (options?.skipDeferredRefresh === true) return
    setTimeout(() => {
      void this.scheduleObserve(sessionId)
      if (this.state.semantic[sessionId] === undefined) {
        void this.reloadSemantic(sessionId).catch(() => {})
      } else {
        void this.refreshSemanticTail(sessionId).catch(() => {})
      }
      this.scheduleTimelinesRefresh(sessionId)
      this.scheduleTitleViewRefresh(sessionId)
      void this.refreshSessionArtifacts(sessionId).catch(() => {})
      void this.refreshSessionWindow(sessionId).catch(() => {})
    }, 0)
  }

  private scheduleTimelinesRefresh(sessionId: string) {
    if (this.timelinesInFlight.has(sessionId)) {
      this.timelinesPending.add(sessionId)
      return
    }
    if (this.timelinesScheduled.has(sessionId)) return
    this.timelinesScheduled.add(sessionId)
    setTimeout(() => {
      this.timelinesScheduled.delete(sessionId)
      if (this.timelinesInFlight.has(sessionId)) {
        this.timelinesPending.add(sessionId)
        return
      }
      this.timelinesInFlight.add(sessionId)
      void this.refreshTimelines(sessionId)
        .catch(() => {})
        .finally(() => {
          this.timelinesInFlight.delete(sessionId)
          if (this.timelinesPending.delete(sessionId)) {
            this.scheduleTimelinesRefresh(sessionId)
          }
        })
    }, 0)
  }

  private scheduleTitleViewRefresh(sessionId: string, title?: string) {
    if (this.titleViewInFlight.has(sessionId)) {
      this.titleViewPending.set(sessionId, title)
      return
    }
    if (this.titleViewScheduled.has(sessionId)) {
      this.titleViewScheduled.set(sessionId, title)
      return
    }
    this.titleViewScheduled.set(sessionId, title)
    setTimeout(() => {
      const requestedTitle = this.titleViewScheduled.get(sessionId)
      this.titleViewScheduled.delete(sessionId)
      if (this.titleViewInFlight.has(sessionId)) {
        this.titleViewPending.set(sessionId, requestedTitle)
        return
      }
      this.titleViewInFlight.add(sessionId)
      void this.refreshTitleView(sessionId, requestedTitle)
        .catch(() => {})
        .finally(() => {
          this.titleViewInFlight.delete(sessionId)
          if (this.titleViewPending.has(sessionId)) {
            const nextTitle = this.titleViewPending.get(sessionId)
            this.titleViewPending.delete(sessionId)
            this.scheduleTitleViewRefresh(sessionId, nextTitle)
          }
        })
    }, 0)
  }

  private scheduleObserve(sessionId: string) {
    if (this.observeInFlight.has(sessionId)) {
      this.observePending.add(sessionId)
      return
    }
    this.observeInFlight.add(sessionId)
    void this.observe(sessionId)
      .catch(() => {})
      .finally(() => {
        this.observeInFlight.delete(sessionId)
        if (this.observePending.delete(sessionId)) {
          this.scheduleObserve(sessionId)
        }
      })
  }

  private scheduleSemanticRefresh(sessionId: string) {
    if (this.semanticRefreshInFlight.has(sessionId)) {
      this.semanticRefreshPending.add(sessionId)
      return
    }
    this.semanticRefreshInFlight.add(sessionId)
    const run = this.semanticNeedsFullReload.has(sessionId)
      ? this.reloadSemantic(sessionId)
      : this.refreshSemanticTail(sessionId)
    void run
      .catch(() => {})
      .finally(() => {
        this.semanticRefreshInFlight.delete(sessionId)
        if (this.semanticRefreshPending.delete(sessionId)) {
          this.scheduleSemanticRefresh(sessionId)
        }
      })
  }

  /** Synchronously computes pruned semantic state from a rewound turn onward until full reload lands. */
  private computePrunedSemanticForRewind(
    sessionId: string,
    rewoundRunId: string,
  ): Record<string, SemanticSessionState> | null {
    const current = this.state.semantic[sessionId]
    if (current === undefined) return null
    const targetTurn = current.turns.find((turn) => turn.id === rewoundRunId)
    if (targetTurn !== undefined) {
      const removedTurnIds = new Set(
        current.turns.filter((turn) => turn.position >= targetTurn.position).map((turn) => turn.id),
      )
      let firstRemovedPos = Number.POSITIVE_INFINITY
      for (const pageItem of current.entries) {
        if (pageItem.entry.turnId !== null && removedTurnIds.has(pageItem.entry.turnId)) {
          firstRemovedPos = Math.min(firstRemovedPos, pageItem.entry.position)
        }
      }
      const turns = current.turns.filter((turn) => turn.position < targetTurn.position)
      const entries = current.entries.filter(
        (pageItem) =>
          pageItem.entry.position < firstRemovedPos &&
          (pageItem.entry.turnId === null || !removedTurnIds.has(pageItem.entry.turnId)),
      )
      const checkpointWindowSnapshots = current.checkpointWindowSnapshots.filter(
        (snapshot) => !removedTurnIds.has(snapshot.turnId),
      )
      const latestCheckpointWindowSnapshotId =
        current.latestCheckpointWindowSnapshotId !== null &&
        checkpointWindowSnapshots.some((snapshot) => snapshot.id === current.latestCheckpointWindowSnapshotId)
          ? current.latestCheckpointWindowSnapshotId
          : null
      return {
        ...this.state.semantic,
        [sessionId]: {
          ...current,
          turns,
          entries,
          checkpointWindowSnapshots,
          latestCheckpointWindowSnapshotId,
        },
      }
    }
    let firstRemovedPos = Number.POSITIVE_INFINITY
    for (const pageItem of current.entries) {
      if (pageItem.entry.turnId === rewoundRunId) {
        firstRemovedPos = Math.min(firstRemovedPos, pageItem.entry.position)
      }
    }
    if (Number.isFinite(firstRemovedPos)) {
      const entries = current.entries.filter((pageItem) => pageItem.entry.position < firstRemovedPos)
      const checkpointWindowSnapshots = current.checkpointWindowSnapshots.filter(
        (snapshot) => snapshot.turnId !== rewoundRunId,
      )
      const latestCheckpointWindowSnapshotId =
        current.latestCheckpointWindowSnapshotId !== null &&
        checkpointWindowSnapshots.some((snapshot) => snapshot.id === current.latestCheckpointWindowSnapshotId)
          ? current.latestCheckpointWindowSnapshotId
          : null
      return {
        ...this.state.semantic,
        [sessionId]: {
          ...current,
          entries,
          checkpointWindowSnapshots,
          latestCheckpointWindowSnapshotId,
        },
      }
    }
    if (current.olderEntriesCursor !== null) {
      return {
        ...this.state.semantic,
        [sessionId]: {
          ...current,
          turns: [],
          entries: [],
          checkpointWindowSnapshots: [],
          latestCheckpointWindowSnapshotId: null,
          olderEntriesCursor: null,
          loadingOlderEntries: false,
        },
      }
    }
    return null
  }

  private upsert(session: SessionSummary) {
    const sessions = this.state.sessions.filter((known) => known.id !== session.id)
    this.set({ sessions: [session, ...sessions].sort((a, b) => b.createdAt - a.createdAt) })
  }

  private flushPendingDeltas() {
    if (this.cancelDeltaFrame !== null) {
      this.cancelDeltaFrame()
      this.cancelDeltaFrame = null
    }
    if (this.pendingDeltas.length === 0) return
    const batch = this.pendingDeltas.splice(0, this.pendingDeltas.length)
    const projections = this.state.projections
    let nextProjections: Record<string, SessionProjection> | null = null
    for (const event of batch) {
      const currentMap = nextProjections ?? projections
      const current = currentMap[event.sessionId] ?? emptyProjection(event.sessionId)
      const next = applyEvent(current, event)
      if (next !== current) {
        nextProjections ??= { ...projections }
        nextProjections[event.sessionId] = next
      }
    }
    if (nextProjections !== null) {
      this.set({ projections: nextProjections })
    }
  }

  private apply(event: SessionEvent) {
    const isDelta =
      event.event.type === "TEXT_MESSAGE_CONTENT" ||
      event.event.type === "REASONING_MESSAGE_CONTENT" ||
      event.event.type === "TOOL_CALL_ARGS"
    if (isDelta && this.ports.scheduleFrame !== undefined) {
      this.pendingDeltas.push(event)
      if (this.cancelDeltaFrame === null) {
        this.cancelDeltaFrame = this.ports.scheduleFrame(() => {
          this.cancelDeltaFrame = null
          this.flushPendingDeltas()
        })
      }
      return
    }
    if (this.pendingDeltas.length > 0) {
      this.flushPendingDeltas()
    }
    const projections = this.state.projections
    const projection = projections[event.sessionId] ?? emptyProjection(event.sessionId)
    const next = applyEvent(projection, event)
    const prunedSemantic =
      event.event.type === "SESSION_REWOUND"
        ? this.computePrunedSemanticForRewind(event.sessionId, event.event.runId)
        : null
    if (next !== projection || prunedSemantic !== null) {
      this.set({
        ...(next !== projection ? { projections: { ...projections, [event.sessionId]: next } } : {}),
        ...(prunedSemantic !== null ? { semantic: prunedSemantic } : {}),
      })
    }
    if (event.event.type === "SESSION_TITLE_UPDATED") {
      const { title, source } = event.event
      const existing = this.state.sessions.find((candidate) => candidate.id === event.sessionId)
      if (existing !== undefined && (existing.title !== title || existing.titleSource !== source)) {
        this.upsert({ ...existing, title, titleSource: source })
      }
    }
    if (
      [
        "OBSERVATION_CHANGED",
        "INPUT_WAITING",
        "INPUT_WAITING_UPDATED",
        "INPUT_WAITING_REMOVED",
        "INPUT_WAITING_REORDERED",
        "INPUT_RECEIVED",
        "SELECTION_CHANGED",
        "SESSION_REWOUND",
        "RUN_STARTED",
        "MODEL_CALL_COMMITTED",
        "RUN_FINISHED",
        "RUN_ERROR",
        "RUN_INTERRUPTED",
        "ACTION_ATTENTION",
        "ACTION_SETTLED",
      ].includes(event.event.type)
    ) {
      this.scheduleObserve(event.sessionId)
    }
    if (event.event.type === "SESSION_REWOUND") {
      this.semanticRewindEpoch.set(event.sessionId, (this.semanticRewindEpoch.get(event.sessionId) ?? 0) + 1)
      this.semanticNeedsFullReload.add(event.sessionId)
      this.semanticReloadSeq.set(event.sessionId, (this.semanticReloadSeq.get(event.sessionId) ?? 0) + 1)
      this.scheduleSemanticRefresh(event.sessionId)
      this.scheduleTimelinesRefresh(event.sessionId)
      this.scheduleTitleViewRefresh(event.sessionId)
    } else if (
      ["RUN_STARTED", "MODEL_CALL_COMMITTED", "TOOL_CALL_RESULT", "RUN_FINISHED", "RUN_ERROR", "RUN_INTERRUPTED"].includes(
        event.event.type,
      )
    ) {
      this.scheduleSemanticRefresh(event.sessionId)
    }
    if (
      ["TIMELINE_ENTRY", "TIMELINE_ENTRY_REPLACED", "CHECKPOINT_WINDOW_SEEDED", "RUN_FINISHED"].includes(
        event.event.type,
      )
    ) {
      this.scheduleTimelinesRefresh(event.sessionId)
    }
    if (["SELECTION_CHANGED", "PERMISSION_RESOLVED"].includes(event.event.type)) {
      this.scheduleTitleViewRefresh(event.sessionId)
    }
  }

  /** Applies live Artifact and Secondary Window broadcasts received over `/v1/web-state`. */
  applyWebArtifactMessage(message: WebArtifactSyncMessage) {
    if (message.type === "web.window.updated") {
      const current = this.state.windowStates[message.window.sessionId]
      const next = applySessionWindowUpdate(current, message.window)
      if (next !== current) {
        this.set({ windowStates: { ...this.state.windowStates, [message.window.sessionId]: next } })
      }
      return
    }
    if (message.type === "web.artifact.linked") {
      const artifact = message.artifact
      const existingList = this.state.artifactsBySession[message.sessionId] ?? []
      const nextList = [artifact, ...existingList.filter((item) => item.id !== artifact.id)].sort(
        (a, b) => b.updatedAt - a.updatedAt,
      )
      this.set({
        artifactsById: { ...this.state.artifactsById, [artifact.id]: artifact },
        artifactsBySession: { ...this.state.artifactsBySession, [message.sessionId]: nextList },
      })
      return
    }
    if (message.type === "web.artifact.unlinked") {
      const artifactId = message.artifactId
      if (message.reason === "deleted") {
        const nextById = { ...this.state.artifactsById }
        delete nextById[artifactId]
        const nextStates = { ...this.state.artifactStatesById }
        delete nextStates[artifactId]
        const nextBySession: Record<string, ReadonlyArray<ArtifactSummary>> = {}
        for (const [sid, list] of Object.entries(this.state.artifactsBySession)) {
          nextBySession[sid] = list.filter((item) => item.id !== artifactId)
        }
        this.set({
          artifactsById: nextById,
          artifactStatesById: nextStates,
          artifactsBySession: nextBySession,
        })
      } else {
        const existingList = this.state.artifactsBySession[message.sessionId] ?? []
        this.set({
          artifactsBySession: {
            ...this.state.artifactsBySession,
            [message.sessionId]: existingList.filter((item) => item.id !== artifactId),
          },
        })
      }
      return
    }
    if (message.type === "web.artifact.updated") {
      const artifact = message.artifact
      const nextBySession: Record<string, ReadonlyArray<ArtifactSummary>> = {}
      for (const [sid, list] of Object.entries(this.state.artifactsBySession)) {
        nextBySession[sid] = list.some((item) => item.id === artifact.id)
          ? list.map((item) => (item.id === artifact.id ? artifact : item)).sort((a, b) => b.updatedAt - a.updatedAt)
          : list
      }
      this.set({
        artifactsById: { ...this.state.artifactsById, [artifact.id]: artifact },
        artifactsBySession: nextBySession,
      })
      return
    }
    if (message.type === "web.artifact.state") {
      const existingState = this.state.artifactStatesById[message.artifactId]
      if (existingState !== undefined && message.stateVersion < existingState.stateVersion) return
      const nextStates: Record<string, ArtifactRuntimeState> = {
        ...this.state.artifactStatesById,
        [message.artifactId]: {
          state: message.state,
          stateVersion: message.stateVersion,
          updatedAt: message.updatedAt,
        },
      }
      const existingSummary = this.state.artifactsById[message.artifactId]
      if (existingSummary === undefined) {
        this.set({ artifactStatesById: nextStates })
        return
      }
      const updatedSummary: ArtifactSummary = {
        ...existingSummary,
        stateVersion: Math.max(existingSummary.stateVersion, message.stateVersion),
        updatedAt: Math.max(existingSummary.updatedAt, message.updatedAt),
      }
      const nextBySession: Record<string, ReadonlyArray<ArtifactSummary>> = {}
      for (const [sid, list] of Object.entries(this.state.artifactsBySession)) {
        nextBySession[sid] = list.some((item) => item.id === message.artifactId)
          ? list.map((item) => (item.id === message.artifactId ? updatedSummary : item))
          : list
      }
      this.set({
        artifactStatesById: nextStates,
        artifactsById: { ...this.state.artifactsById, [message.artifactId]: updatedSummary },
        artifactsBySession: nextBySession,
      })
    }
  }

  private desiredActions(): ReadonlyArray<string> {
    return this.serverSupportedActions.filter(
      (name) => name === QUESTIONS_ACTION || name === PERMISSION_ACTION,
    )
  }

  private async syncAdvertisedActions(connection: Connection | null = this.connection): Promise<void> {
    if (connection === null || this.connection !== connection) return
    const actions = this.desiredActions()
    const key = actions.join(",")
    if (key === this.advertisedActionsKey) return
    this.advertisedActionsKey = key
    try {
      await connection.request("client.setActions", { actions })
    } catch {
      if (this.advertisedActionsKey === key) this.advertisedActionsKey = null
    }
  }

  /** Attaches the `/v1/web-state` mount presence bridge owned by `WebStateClient`. */
  setMountedArtifactHostBridge(bridge: MountedArtifactHostBridge | null) {
    for (const host of this.mountedArtifactHosts) {
      host.bridgeCleanup?.()
      host.bridgeCleanup = null
    }
    this.mountedArtifactHostBridge = bridge
    if (bridge !== null) {
      for (const host of this.mountedArtifactHosts) {
        host.bridgeCleanup = bridge(host.sessionId, host.artifactId, host.execute)
      }
    }
  }

  /**
   * Registers the currently mounted, ready custom app iframe host so `/v1/web-state`
   * advertises mount presence and routes live `artifact_interact mode="client"` commands.
   */
  registerMountedArtifactHost(
    sessionId: string,
    artifactId: string,
    execute: MountedArtifactCommandHandler,
  ): () => void {
    const entry = {
      sessionId,
      artifactId,
      execute,
      bridgeCleanup: this.mountedArtifactHostBridge?.(sessionId, artifactId, execute) ?? null,
    }
    this.mountedArtifactHosts.push(entry)
    return () => {
      entry.bridgeCleanup?.()
      entry.bridgeCleanup = null
      const idx = this.mountedArtifactHosts.indexOf(entry)
      if (idx >= 0) {
        this.mountedArtifactHosts.splice(idx, 1)
      }
    }
  }

  /** Records a declared action so the UI's answer can complete this exact assignment. */
  private receiveAction(action: { actionId: string; sessionId: string; name: string; arguments: unknown }) {
    let subjectId: string
    if (action.name === QUESTIONS_ACTION) {
      const decoded = Schema.decodeUnknownResult(QuestionsActionArgs)(action.arguments)
      if (decoded._tag === "Failure") return
      subjectId = decoded.success.questionSetId
    } else if (action.name === PERMISSION_ACTION) {
      const decoded = Schema.decodeUnknownResult(PermissionActionArgs)(action.arguments)
      if (decoded._tag === "Failure") return
      subjectId = decoded.success.requestId
    } else return
    this.pendingActions.set(`${action.sessionId}:${action.name}:${subjectId}`, { ...action, subjectId })
    const questions =
      action.name === QUESTIONS_ACTION
        ? [...this.state.owned.questions.filter((id) => id !== subjectId), subjectId]
        : this.state.owned.questions
    const permissions =
      action.name === PERMISSION_ACTION
        ? [...this.state.owned.permissions.filter((id) => id !== subjectId), subjectId]
        : this.state.owned.permissions
    this.set({ owned: { questions, permissions } })
  }

  private cancelAction(actionId: string) {
    for (const [key, action] of this.pendingActions) {
      if (action.actionId !== actionId) continue
      this.pendingActions.delete(key)
      const field = action.name === QUESTIONS_ACTION ? "questions" : "permissions"
      this.set({ owned: { ...this.state.owned, [field]: this.state.owned[field].filter((id) => id !== action.subjectId) } })
    }
  }

  private async completeAction(action: PendingAction, result: unknown) {
    let keepOpen = false
    try {
      await this.call("action.complete", { sessionId: action.sessionId, actionId: action.actionId, result })
    } catch (error) {
      if (error instanceof ProtocolError && error.code === ErrorCode.invalidParams) keepOpen = true
      throw error
    } finally {
      if (!keepOpen) {
        const key = `${action.sessionId}:${action.name}:${action.subjectId}`
        if (this.pendingActions.get(key)?.actionId === action.actionId) this.pendingActions.delete(key)
        const field = action.name === QUESTIONS_ACTION ? "questions" : "permissions"
        this.set({ owned: { ...this.state.owned, [field]: this.state.owned[field].filter((id) => id !== action.subjectId) } })
      }
    }
  }

  private async call<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
    const connection = this.connection
    if (connection === null || this.state.status !== "connected") throw new ConnectionClosed()
    try {
      return await connection.request(method, params)
    } catch (error) {
      this.set({ error: messageOf(error) })
      throw error
    }
  }

  private activeId(): string {
    const sessionId = this.state.activeSessionId
    if (sessionId === null) throw new Error("no session is open")
    return sessionId
  }

  async refreshSessions() {
    const { sessions } = await this.call("session.list", {})
    this.set({ sessions })
  }

  async setTitle(sessionId: string, title: string | null) {
    const { session } = await this.call("session.setTitle", { sessionId, title })
    this.upsert(session)
    return session
  }

  /** Opens a session: unsubscribes the one open before and subscribes after its last seen event. */
  async open(sessionId: string) {
    const previous = this.state.activeSessionId
    if (previous === sessionId) return
    this.set({ activeSessionId: sessionId, error: null })
    const connection = this.connection
    if (connection === null || this.state.status !== "connected") return
    if (previous !== null) void connection.request("session.unsubscribe", { sessionId: previous }).catch(() => {})
    try {
      await this.subscribe(connection, sessionId)
    } catch (error) {
      if (this.state.activeSessionId === sessionId) this.set({ activeSessionId: null })
      throw error
    }
  }

  /** Closes the currently open session without signing out. */
  close() {
    const previous = this.state.activeSessionId
    if (previous === null) return
    this.set({ activeSessionId: null, error: null })
    const connection = this.connection
    if (connection !== null && this.state.status === "connected") {
      void connection.request("session.unsubscribe", { sessionId: previous }).catch(() => {})
    }
  }

  async createSession(options: {
    readonly title?: string
    readonly model?: string | null
    readonly temperature?: number | null
    readonly reasoningEffort?: string | null
    readonly maxCheckpointWindowSize?: number | null
  }) {
    const hasModel =
      options.model !== undefined ||
      options.temperature !== undefined ||
      options.reasoningEffort !== undefined
    const selection: SelectionPatch = {
      ...(options.title === undefined ? {} : { title: options.title }),
      ...(hasModel
        ? {
            model: {
              ...(options.model === undefined ? {} : { id: options.model }),
              ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
              ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
            },
          }
        : {}),
      ...(options.maxCheckpointWindowSize === undefined
        ? {}
        : { maxCheckpointWindowSize: options.maxCheckpointWindowSize }),
    }
    const { session } = await this.call(
      "session.create",
      Object.keys(selection).length === 0 ? {} : { selection },
    )
    this.upsert(session)
    await this.open(session.id)
    return session
  }

  /** Sends input to the open session as steering unless queued. */
  async send(text: string, mode?: InputMode) {
    const sessionId = this.activeId()
    const question = [...this.pendingActions.values()].find(
      (action) => action.sessionId === sessionId && action.name === QUESTIONS_ACTION,
    )
    const selection = this.state.requestedSelections[sessionId]
    const result = await this.call("session.input", {
      sessionId,
      text,
      ...(mode === undefined ? {} : { mode }),
      ...(selection === undefined ? {} : { selection }),
      submissionId: crypto.randomUUID(),
    })
    if (selection !== undefined && this.state.requestedSelections[sessionId] === selection) {
      const requestedSelections = { ...this.state.requestedSelections }
      delete requestedSelections[sessionId]
      this.set({ requestedSelections })
    }
    if (question !== undefined && mode !== "queue") {
      await this.completeAction(question, { kind: "repliedByMessage" }).catch(() => {})
    }
    return result
  }

  /** Submits one immutable snapshot with a caller-owned identity. */
  async submit(
    sessionId: string,
    input: {
      readonly text: string
      readonly mode: InputMode
      readonly submissionId: string
      readonly attachments?: ReadonlyArray<RetainedAttachmentRef>
      readonly selection?: SelectionPatch
    },
  ): Promise<InputReceipt> {
    const question = [...this.pendingActions.values()].find(
      (action) => action.sessionId === sessionId && action.name === QUESTIONS_ACTION,
    )
    if (question !== undefined && input.mode !== "queue") this.unreconciledQuestions.set(input.submissionId, question)
    const result = await this.call("session.input", {
      sessionId,
      text: input.text,
      mode: input.mode,
      submissionId: input.submissionId,
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
      ...(input.selection === undefined ? {} : { selection: input.selection }),
    })
    if (question !== undefined && input.mode !== "queue") {
      await this.completeAction(question, { kind: "repliedByMessage" }).catch(() => {})
      this.unreconciledQuestions.delete(input.submissionId)
    }
    return result.receipt
  }

  /** Updates a still-waiting user input in place on the harness. */
  async updatePendingInput(
    sessionId: string,
    inputId: string,
    update: {
      readonly text: string
      readonly attachments?: ReadonlyArray<RetainedAttachmentRef>
      readonly selection?: SelectionPatch
    },
  ): Promise<{ readonly inputId: string }> {
    return this.call("session.input.update", {
      sessionId,
      inputId,
      text: update.text,
      ...(update.attachments === undefined ? {} : { attachments: update.attachments }),
      ...(update.selection === undefined ? {} : { selection: update.selection }),
    })
  }

  /** Deletes a still-waiting user input before admission. */
  async deletePendingInput(sessionId: string, inputId: string): Promise<{ readonly deleted: true }> {
    return this.call("session.input.delete", { sessionId, inputId })
  }

  /** Starts a frozen waiting human input immediately, or promotes a queued input to steer while running. */
  async sendNowPendingInput(
    sessionId: string,
    inputId: string,
  ): Promise<{ readonly inputId: string; readonly disposition: "started" | "promoted" }> {
    return this.call("session.input.sendNow", { sessionId, inputId })
  }

  /** Reorders still-waiting human inputs into the given admission order. */
  async reorderPendingInputs(
    sessionId: string,
    inputIds: ReadonlyArray<string>,
  ): Promise<{ readonly inputIds: ReadonlyArray<string> }> {
    return this.call("session.input.reorder", { sessionId, inputIds: [...inputIds] })
  }

  async cancel(expected?: string) {
    const sessionId = this.activeId()
    const expectedTurnId = expected ?? this.state.projections[sessionId]?.runId
    if (expectedTurnId === null || expectedTurnId === undefined) return
    return this.call("session.cancel", { sessionId, expectedTurnId })
  }

  /** Retries an idle session whose last turn ended abnormally, applying an optional selection patch. */
  async retrySession(sessionId?: string, selection?: SelectionPatch) {
    const targetSessionId = sessionId ?? this.activeId()
    const effectiveSelection = selection ?? this.state.requestedSelections[targetSessionId]
    await this.call("session.retry", {
      sessionId: targetSessionId,
      ...(effectiveSelection === undefined || Object.keys(effectiveSelection).length === 0
        ? {}
        : { selection: effectiveSelection }),
    })
    if (effectiveSelection !== undefined && this.state.requestedSelections[targetSessionId] === effectiveSelection) {
      const next = { ...this.state.requestedSelections }
      delete next[targetSessionId]
      this.set({ requestedSelections: next })
    }
    void this.observe(targetSessionId).catch(() => {})
  }

  /** Accumulates a local selection change until the next message or rewind submission. */
  async setSelection(patch: SelectionPatch) {
    const sessionId = this.activeId()
    const current = this.state.requestedSelections[sessionId]
    this.set({
      requestedSelections: {
        ...this.state.requestedSelections,
        [sessionId]: mergeSelectionPatch(current, patch),
      },
    })
  }

  /** Requests a title change without changing an omitted model or effort. */
  async setTitleKey(title: string) {
    await this.setSelection({ title })
  }

  /** Requests a model change, resetting temperature, effort, and checkpoint window size unless specified. */
  async setModel(model: string, reasoningEffort?: string | null) {
    await this.setSelection({
      model: { id: model, temperature: null, reasoningEffort: reasoningEffort ?? null },
      maxCheckpointWindowSize: null,
    })
  }

  /** Requests an explicit effort, or null for the requested model's default. */
  async setReasoningEffort(reasoningEffort: string | null) {
    await this.setSelection({ model: { reasoningEffort } })
  }

  /** Requests the explicitly unconfigured model state. */
  async clearModel() {
    await this.setSelection({
      model: { id: null, temperature: null, reasoningEffort: null },
      maxCheckpointWindowSize: null,
    })
  }

  /** Answers the open session's question set; a question without a selection or note is skipped. */
  async answerQuestion(questionSetId: string, answers: ReadonlyArray<{ readonly id: string; readonly selection?: string; readonly note?: string }>) {
    const sessionId = this.activeId()
    const action = this.pendingActions.get(`${sessionId}:${QUESTIONS_ACTION}:${questionSetId}`)
    if (action === undefined) throw new Error("the question set is no longer waiting for an answer")
    await this.completeAction(action, { kind: "answered", answers: [...answers] })
  }

  /** Answers a permission request; a message goes only with a rejection, as the call's result. */
  async answerPermission(requestId: string, answer: PermissionAnswer, message?: string) {
    const sessionId = this.activeId()
    const trimmed = answer === "reject" ? (message?.trim() ?? "") : ""
    const action = this.pendingActions.get(`${sessionId}:${PERMISSION_ACTION}:${requestId}`)
    if (action === undefined) throw new Error("the permission request is no longer waiting for an answer")
    await this.completeAction(action, trimmed === "" ? { answer } : { answer, message: trimmed })
  }

  /** The current access credential, for the separately authenticated web-state socket. */
  accessToken(): { readonly token: string; readonly expiresAt: number } | null {
    return this.access
  }

  /** Renews the access credential on a side connection without replacing the direct harness socket. */
  async renewAccessToken(): Promise<void> {
    if (this.state.status !== "connected" || this.connection === null) return
    const generation = this.generation
    const side = new Connection(this.state.serverUrl, this.ports, {
      onEvent: () => {},
      onActionExecute: () => {},
      onActionCancel: () => {},
      onClose: () => {},
    })
    this.side = side
    try {
      await this.refreshOn(side, generation)
    } finally {
      if (this.side === side) this.side = null
      side.close()
    }
  }

  /** A coherent owner observation for one session, cached for the UI. */
  async observe(sessionId: string): Promise<SessionObservation> {
    const observation = await this.call("session.observe", { sessionId })
    this.set({ observations: { ...this.state.observations, [sessionId]: observation } })
    return observation
  }

  /** Loads the newest tail page of a session's semantic history under one revision, restarting on stale-revision conflicts. */
  async reloadSemantic(sessionId: string): Promise<void> {
    const connection = this.connection
    if (connection === null || this.state.status !== "connected") return
    const rewindEpoch = this.semanticRewindEpoch.get(sessionId) ?? 0
    const seq = (this.semanticReloadSeq.get(sessionId) ?? 0) + 1
    this.semanticReloadSeq.set(sessionId, seq)
    this.semanticResetSeq.set(sessionId, (this.semanticResetSeq.get(sessionId) ?? 0) + 1)

    const isCurrent = () =>
      this.connection === connection &&
      this.state.status === "connected" &&
      this.semanticReloadSeq.get(sessionId) === seq

    const maxAttempts = 3
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (!isCurrent()) return
      try {
        const entriesPage = await connection.request("session.semantics.page", {
          sessionId,
          object: "entries",
          direction: "backward",
          limit: 100,
        })
        if (!isCurrent()) return
        if (entriesPage.object !== "entries") throw new Error("the harness returned the wrong semantic page")
        const revision = entriesPage.revision
        const [turnsPage, checkpointWindowsResult, snapshotsPage] = await Promise.all([
          connection.request("session.semantics.page", {
            sessionId,
            object: "turns",
            revision,
            direction: "backward",
            limit: 100,
          }),
          connection.request("session.checkpointWindows.list", { sessionId }),
          connection.request("session.checkpointWindows.snapshots", {
            sessionId,
            direction: "backward",
            limit: 200,
          }),
        ])
        if (!isCurrent()) return
        if (turnsPage.object !== "turns") throw new Error("the harness returned the wrong turn page")
        this.set({
          semantic: {
            ...this.state.semantic,
            [sessionId]: {
              revision,
              turns: [...turnsPage.items],
              entries: [...entriesPage.items],
              checkpointWindows: [...checkpointWindowsResult.checkpointWindows],
              checkpointWindowSnapshots: [...snapshotsPage.items],
              latestCheckpointWindowSnapshotId: checkpointWindowsResult.latestSnapshotId ?? entriesPage.latestCheckpointWindowSnapshotId,
              olderEntriesCursor: entriesPage.nextCursor,
              loadingOlderEntries: false,
            },
          },
        })
        if ((this.semanticRewindEpoch.get(sessionId) ?? 0) === rewindEpoch) {
          this.semanticNeedsFullReload.delete(sessionId)
        }
        return
      } catch (error) {
        if (error instanceof ProtocolError && error.code === ErrorCode.conflict) {
          if (attempt + 1 < maxAttempts) continue
          return
        }
        if (error instanceof ConnectionClosed || !isCurrent()) return
        throw error
      }
    }
  }

  /** Incrementally merges the latest tail page into already-loaded semantic history, keeping older loaded pages intact. */
  async refreshSemanticTail(sessionId: string): Promise<void> {
    const existing = this.state.semantic[sessionId]
    if (this.semanticNeedsFullReload.has(sessionId) || existing === undefined || existing.entries.length === 0) {
      await this.reloadSemantic(sessionId)
      return
    }
    const connection = this.connection
    if (connection === null || this.state.status !== "connected") return
    const seq = (this.semanticReloadSeq.get(sessionId) ?? 0) + 1
    this.semanticReloadSeq.set(sessionId, seq)

    const isCurrent = () =>
      this.connection === connection &&
      this.state.status === "connected" &&
      this.semanticReloadSeq.get(sessionId) === seq &&
      !this.semanticNeedsFullReload.has(sessionId)

    const maxAttempts = 3
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (!isCurrent()) return
      try {
        const latestEntries = await connection.request("session.semantics.page", {
          sessionId,
          object: "entries",
          direction: "backward",
          limit: 60,
        })
        if (!isCurrent()) return
        if (latestEntries.object !== "entries") throw new Error("the harness returned the wrong semantic page")
        const revision = latestEntries.revision
        const [latestTurns, checkpointWindowsResult, latestSnapshots] = await Promise.all([
          connection.request("session.semantics.page", {
            sessionId,
            object: "turns",
            revision,
            direction: "backward",
            limit: 60,
          }),
          connection.request("session.checkpointWindows.list", { sessionId }),
          connection.request("session.checkpointWindows.snapshots", {
            sessionId,
            direction: "backward",
            limit: 200,
          }),
        ])
        if (!isCurrent()) return
        if (latestTurns.object !== "turns") {
          throw new Error("the harness returned the wrong semantic page")
        }
        const current = this.state.semantic[sessionId]
        const latestSnapshotId = checkpointWindowsResult.latestSnapshotId ?? latestEntries.latestCheckpointWindowSnapshotId
        if (current === undefined || current.entries.length === 0) {
          this.set({
            semantic: {
              ...this.state.semantic,
              [sessionId]: {
                revision,
                turns: [...latestTurns.items],
                entries: [...latestEntries.items],
                checkpointWindows: [...checkpointWindowsResult.checkpointWindows],
                checkpointWindowSnapshots: [...latestSnapshots.items],
                latestCheckpointWindowSnapshotId: latestSnapshotId,
                olderEntriesCursor: latestEntries.nextCursor,
                loadingOlderEntries: false,
              },
            },
          })
          return
        }
        const prevLastPos = current.entries.at(-1)?.entry.position ?? 0
        const nextFirstPos = latestEntries.items[0]?.entry.position ?? 0
        const contiguous = latestEntries.items.length === 0 || nextFirstPos <= prevLastPos + 1
        let mergedEntries: ReadonlyArray<SemanticPageEntry>
        let olderEntriesCursor: string | null
        if (contiguous) {
          const byId = new Map<string, SemanticPageEntry>()
          for (const item of current.entries) byId.set(item.entry.id, item)
          for (const item of latestEntries.items) byId.set(item.entry.id, item)
          mergedEntries = [...byId.values()].sort((a, b) => a.entry.position - b.entry.position)
          olderEntriesCursor = current.olderEntriesCursor
        } else {
          this.semanticResetSeq.set(sessionId, (this.semanticResetSeq.get(sessionId) ?? 0) + 1)
          mergedEntries = [...latestEntries.items]
          olderEntriesCursor = latestEntries.nextCursor
        }
        const turnsById = new Map<string, Turn>()
        for (const turn of current.turns) turnsById.set(turn.id, turn)
        for (const turn of latestTurns.items) turnsById.set(turn.id, turn)
        const mergedTurns = [...turnsById.values()].sort((a, b) => a.position - b.position)
        const snapshotsById = new Map<string, CheckpointWindowSnapshotSummary>()
        for (const snap of current.checkpointWindowSnapshots) snapshotsById.set(snap.id, snap)
        for (const snap of latestSnapshots.items) snapshotsById.set(snap.id, snap)
        const mergedSnapshots = [...snapshotsById.values()]
        this.set({
          semantic: {
            ...this.state.semantic,
            [sessionId]: {
              revision,
              turns: mergedTurns,
              entries: mergedEntries,
              checkpointWindows: [...checkpointWindowsResult.checkpointWindows],
              checkpointWindowSnapshots: mergedSnapshots,
              latestCheckpointWindowSnapshotId: latestSnapshotId,
              olderEntriesCursor,
              loadingOlderEntries: contiguous ? current.loadingOlderEntries : false,
            },
          },
        })
        return
      } catch (error) {
        if (error instanceof ProtocolError && error.code === ErrorCode.conflict) {
          if (attempt + 1 < maxAttempts) continue
          return
        }
        if (error instanceof ConnectionClosed || !isCurrent()) return
        throw error
      }
    }
  }

  /** Prepends the next older backward page of semantic entries when the user scrolls up in a large session. */
  async loadOlderSemanticEntries(sessionId: string, limit = 100): Promise<boolean> {
    const connection = this.connection
    if (connection === null || this.state.status !== "connected") return false
    const current = this.state.semantic[sessionId]
    if (current === undefined || current.olderEntriesCursor === null || current.loadingOlderEntries) return false

    const cursor = current.olderEntriesCursor
    const resetSeq = this.semanticResetSeq.get(sessionId) ?? 0
    this.set({
      semantic: {
        ...this.state.semantic,
        [sessionId]: { ...current, loadingOlderEntries: true },
      },
    })

    const clearLoading = () => {
      const latest = this.state.semantic[sessionId]
      if (
        latest !== undefined &&
        latest.loadingOlderEntries &&
        (this.semanticResetSeq.get(sessionId) ?? 0) === resetSeq &&
        latest.olderEntriesCursor === cursor
      ) {
        this.set({
          semantic: {
            ...this.state.semantic,
            [sessionId]: { ...latest, loadingOlderEntries: false },
          },
        })
      }
    }

    const maxAttempts = 3
    let revision = current.revision
    try {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          const page = await connection.request("session.semantics.page", {
            sessionId,
            object: "entries",
            revision,
            cursor,
            direction: "backward",
            limit,
          })
          if (page.object !== "entries") throw new Error("the harness returned the wrong semantic page")
          const latest = this.state.semantic[sessionId]
          if (
            latest === undefined ||
            this.connection !== connection ||
            (this.semanticResetSeq.get(sessionId) ?? 0) !== resetSeq ||
            latest.olderEntriesCursor !== cursor
          ) {
            clearLoading()
            return false
          }
          const byId = new Map<string, SemanticPageEntry>()
          for (const item of page.items) byId.set(item.entry.id, item)
          for (const item of latest.entries) byId.set(item.entry.id, item)
          const merged = [...byId.values()].sort((a, b) => a.entry.position - b.entry.position)
          this.set({
            semantic: {
              ...this.state.semantic,
              [sessionId]: {
                ...latest,
                revision: page.revision,
                entries: merged,
                olderEntriesCursor: page.nextCursor,
                loadingOlderEntries: false,
              },
            },
          })
          return page.items.length > 0
        } catch (error) {
          if (error instanceof ProtocolError && error.code === ErrorCode.conflict && attempt + 1 < maxAttempts) {
            const latest = this.state.semantic[sessionId]
            if (
              latest === undefined ||
              this.connection !== connection ||
              (this.semanticResetSeq.get(sessionId) ?? 0) !== resetSeq ||
              latest.olderEntriesCursor !== cursor
            ) {
              clearLoading()
              return false
            }
            const probe = await connection.request("session.semantics.page", {
              sessionId,
              object: "entries",
              direction: "backward",
              limit: 1,
            })
            revision = probe.revision
            continue
          }
          throw error
        }
      }
      clearLoading()
      return false
    } catch {
      clearLoading()
      return false
    }
  }

  async semanticBody(sessionId: string, entryId: string, contentId: string): Promise<SemanticEntry> {
    return (await this.call("session.semantics.body", { sessionId, entryId, contentId })).entry
  }

  async checkpointWindowsList(sessionId: string): Promise<{
    readonly checkpointWindows: ReadonlyArray<CheckpointWindowSummary>
    readonly latestSnapshotId: string | null
  }> {
    return await this.call("session.checkpointWindows.list", { sessionId })
  }

  async checkpointWindowSnapshots(
    sessionId: string,
    checkpointWindowPosition?: number,
    limit = 200,
  ): Promise<ReadonlyArray<CheckpointWindowSnapshotSummary>> {
    const result = await this.call("session.checkpointWindows.snapshots", {
      sessionId,
      ...(checkpointWindowPosition === undefined ? {} : { checkpointWindowPosition }),
      direction: "backward",
      limit,
    })
    const current = this.state.semantic[sessionId]
    if (current !== undefined && result.items.length > 0) {
      const byId = new Map<string, CheckpointWindowSnapshotSummary>()
      for (const snap of current.checkpointWindowSnapshots) byId.set(snap.id, snap)
      for (const snap of result.items) byId.set(snap.id, snap)
      this.set({
        semantic: {
          ...this.state.semantic,
          [sessionId]: {
            ...current,
            checkpointWindowSnapshots: [...byId.values()],
            latestCheckpointWindowSnapshotId: result.latestSnapshotId ?? current.latestCheckpointWindowSnapshotId,
          },
        },
      })
    }
    return result.items
  }

  async checkpointWindowSnapshot(sessionId: string, snapshotId: string): Promise<CheckpointWindowSnapshot> {
    return (await this.call("session.checkpointWindows.snapshot", { sessionId, snapshotId })).snapshot
  }

  async checkpointWindowSnapshotForCall(sessionId: string, modelCallId: string): Promise<CheckpointWindowSnapshot> {
    return (await this.call("session.checkpointWindows.snapshot", { sessionId, modelCallId })).snapshot
  }

  async refreshTimelines(sessionId: string): Promise<SessionTimelines | null> {
    const connection = this.connection
    if (connection === null || this.state.status !== "connected") return null
    const seq = (this.timelinesSeq.get(sessionId) ?? 0) + 1
    this.timelinesSeq.set(sessionId, seq)
    try {
      const loaded = await connection.request("session.timelines.get", { sessionId })
      if (this.connection !== connection || this.state.status !== "connected" || this.timelinesSeq.get(sessionId) !== seq) {
        return null
      }
      this.set({ timelines: { ...this.state.timelines, [sessionId]: loaded } })
      return loaded
    } catch (error) {
      if (error instanceof ConnectionClosed || this.connection !== connection || this.timelinesSeq.get(sessionId) !== seq) {
        return null
      }
      throw error
    }
  }

  async refreshTitleView(sessionId: string, title?: string): Promise<SessionTitleView | null> {
    const connection = this.connection
    if (connection === null || this.state.status !== "connected") return null
    const seq = (this.titleViewSeq.get(sessionId) ?? 0) + 1
    this.titleViewSeq.set(sessionId, seq)
    try {
      const loaded = await connection.request("session.title.get", {
        sessionId,
        ...(title === undefined ? {} : { title }),
      })
      if (
        this.connection !== connection ||
        this.state.status !== "connected" ||
        this.titleViewSeq.get(sessionId) !== seq
      ) {
        return null
      }
      this.set({ titleViews: { ...this.state.titleViews, [sessionId]: loaded } })
      return loaded
    } catch (error) {
      if (
        error instanceof ConnectionClosed ||
        this.connection !== connection ||
        this.titleViewSeq.get(sessionId) !== seq
      ) {
        return null
      }
      throw error
    }
  }

  async timelines(sessionId: string): Promise<SessionTimelines> {
    const loaded = await this.call("session.timelines.get", { sessionId })
    this.set({ timelines: { ...this.state.timelines, [sessionId]: loaded } })
    return loaded
  }

  async titleView(sessionId: string, title?: string): Promise<SessionTitleView> {
    const loaded = await this.call("session.title.get", {
      sessionId,
      ...(title === undefined ? {} : { title }),
    })
    this.set({ titleViews: { ...this.state.titleViews, [sessionId]: loaded } })
    return loaded
  }

  async modelUsage(sessionId: string, modelCallIds: ReadonlyArray<string>): Promise<ReadonlyArray<ModelCallUsage>> {
    return (await this.call("session.modelCalls.usage", { sessionId, modelCallIds: [...modelCallIds] })).usage
  }

  async capture(sessionId: string, entryId: string, contentId: string, offset: number, length: number) {
    return (await this.call("content.capture", { sessionId, entryId, contentId, offset, length })).capture
  }

  async inputReceipt(sessionId: string, submissionId: string): Promise<InputReceipt | null> {
    const result = await this.call("session.input.receipt", { sessionId, submissionId })
    return result.kind === "observed" ? result.receipt : null
  }

  /** Completes a steering question after a receipt proves the lost input was accepted. */
  async reconcileSubmission(sessionId: string, submissionId: string): Promise<void> {
    const question = this.unreconciledQuestions.get(submissionId)
    if (question === undefined || question.sessionId !== sessionId) return
    this.unreconciledQuestions.delete(submissionId)
    await this.completeAction(question, { kind: "repliedByMessage" }).catch(() => {})
  }

  async grants(sessionId: string): Promise<ReadonlyArray<ApprovalGrant>> {
    return (await this.call("session.grants.list", { sessionId })).grants
  }

  async revokeGrant(sessionId: string, title: string, position: number): Promise<boolean> {
    const revoked = (await this.call("session.grants.revoke", { sessionId, title, position })).revoked
    this.scheduleTitleViewRefresh(sessionId, title)
    return revoked
  }

  async clearGrants(sessionId: string, title: string): Promise<number> {
    const cleared = (await this.call("session.grants.clear", { sessionId, title })).cleared
    this.scheduleTitleViewRefresh(sessionId, title)
    return cleared
  }

  async historyResult(sessionId: string, operationId: string): Promise<HistoryOperationResult> {
    return this.call("session.history.result", { sessionId, operationId })
  }

  /** Uploads one file into a draft-owned staging area and returns its retained reference. */
  async uploadFile(file: File, draftId: string): Promise<RetainedAttachmentRef> {
    const bytes = new Uint8Array(await file.arrayBuffer())
    const digest = await sha256Hex(bytes)
    let upload = (
      await this.call("upload.create", {
        draftId,
        name: file.name,
        mediaType: file.type === "" ? "application/octet-stream" : file.type,
        size: bytes.byteLength,
      })
    ).upload
    for (let offset = 0; offset < bytes.byteLength; offset += UPLOAD_CHUNK_BYTES) {
      upload = (
        await this.call("upload.append", {
          uploadId: upload.uploadId,
          offset,
          data: base64(bytes.subarray(offset, Math.min(bytes.byteLength, offset + UPLOAD_CHUNK_BYTES))),
        })
      ).upload
    }
    upload = (await this.call("upload.finalize", { uploadId: upload.uploadId, size: bytes.byteLength, digest })).upload
    if (upload.attachmentId === undefined || upload.contentId === undefined) {
      throw new Error("the upload did not return a retained attachment identity")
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

  /** Rechecks staging by upload identity; an expired upload needs explicit reselection. */
  async uploadStatus(uploadId: string) {
    return (await this.call("upload.status", { uploadId })).upload
  }

  /** Stages a supported non-text host or session-workspace file directly into draft uploads. */
  async stagePath(draftId: string, sessionId: string | null, path: string): Promise<StagePathResult> {
    return this.call("upload.stagePath", {
      draftId,
      ...(sessionId === null ? {} : { sessionId }),
      path,
    })
  }

  /** Lists and fuzzy-matches host or session-workspace paths for composer `@` completion. */
  async completePaths(sessionId: string | null, query: string, limit = 15): Promise<PathCompletionResult> {
    return this.call("fs.complete", {
      ...(sessionId === null ? {} : { sessionId }),
      query,
      limit,
    })
  }

  /** Fetches bytes of one owner-staged upload for composer previews. */
  async downloadUploadContent(uploadId: string): Promise<Blob> {
    const token = this.access?.token
    if (token === undefined) throw new Error("not signed in")
    const url = new URL(this.state.serverUrl)
    url.protocol = url.protocol === "wss:" ? "https:" : "http:"
    url.pathname = `${STAGED_UPLOAD_CONTENT_PATH}/${encodeURIComponent(uploadId)}/content`
    url.search = ""
    const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } })
    if (!response.ok) throw new Error(response.status === 401 ? "sign in again" : `upload preview download failed (${response.status})`)
    return (await response.blob()) as Blob
  }

  private putContentBlob(key: string, blob: Blob): Blob {
    const MAX_BLOB_ENTRIES = 24
    const MAX_BLOB_BYTES = 64 * 1024 * 1024
    const existing = this.contentBlobCache.get(key)
    if (existing !== undefined) {
      this.contentBlobCache.delete(key)
      this.contentBlobCache.set(key, existing)
      return existing
    }
    if (blob.size > MAX_BLOB_BYTES) return blob
    this.contentBlobCache.set(key, blob)
    this.contentBlobBytes += blob.size
    while (this.contentBlobCache.size > MAX_BLOB_ENTRIES || this.contentBlobBytes > MAX_BLOB_BYTES) {
      const oldestKey = this.contentBlobCache.keys().next().value
      if (oldestKey === undefined || oldestKey === key) break
      const oldestBlob = this.contentBlobCache.get(oldestKey)
      this.contentBlobCache.delete(oldestKey)
      if (oldestBlob !== undefined) this.contentBlobBytes = Math.max(0, this.contentBlobBytes - oldestBlob.size)
    }
    return blob
  }

  /** Returns a cached content Blob if already downloaded or seeded, refreshing its LRU position. */
  cachedContentBlob(sessionId: string, contentId: string, referenceId: string): Blob | null {
    const key = this.mediaKey(sessionId, contentId, referenceId)
    const blob = this.contentBlobCache.get(key)
    if (blob === undefined) return null
    this.contentBlobCache.delete(key)
    this.contentBlobCache.set(key, blob)
    return blob
  }

  /** Fetches one retained representation with the current access credential; deduplicates and caches Blobs. */
  async downloadContent(sessionId: string, contentId: string, referenceId: string): Promise<Blob> {
    const cached = this.cachedContentBlob(sessionId, contentId, referenceId)
    if (cached !== null) return cached
    const key = this.mediaKey(sessionId, contentId, referenceId)
    const inFlight = this.contentBlobInFlight.get(key)
    if (inFlight !== undefined) return await inFlight
    const token = this.access?.token
    if (token === undefined) throw new Error("not signed in")
    const generation = this.generation
    const url = new URL(this.state.serverUrl)
    url.protocol = url.protocol === "wss:" ? "https:" : "http:"
    url.pathname = `/v1/content/${encodeURIComponent(sessionId)}/${encodeURIComponent(contentId)}/${encodeURIComponent(referenceId)}`
    url.search = ""
    const pending = fetch(url, { headers: { authorization: `Bearer ${token}` } })
      .then(async (response) => {
        if (!response.ok) throw new Error(response.status === 401 ? "sign in again" : `content download failed (${response.status})`)
        const blob = (await response.blob()) as Blob
        if (this.generation === generation) this.putContentBlob(key, blob)
        return blob
      })
      .finally(() => {
        if (this.contentBlobInFlight.get(key) === pending) this.contentBlobInFlight.delete(key)
      })
    this.contentBlobInFlight.set(key, pending)
    return await pending
  }

  private mediaKey(sessionId: string, contentId: string, referenceId: string): string {
    return `${sessionId}\0${contentId}\0${referenceId}`
  }

  private putMediaUrl(key: string, url: string): string {
    const existing = this.mediaUrlCache.get(key)
    if (existing !== undefined) {
      if (existing !== url && typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url)
      this.mediaUrlCache.delete(key)
      this.mediaUrlCache.set(key, existing)
      return existing
    }
    this.mediaUrlCache.set(key, url)
    while (this.mediaUrlCache.size > MAX_MEDIA_CACHE_ENTRIES) {
      const oldestKey = this.mediaUrlCache.keys().next().value
      if (oldestKey === undefined) break
      const oldestUrl = this.mediaUrlCache.get(oldestKey)
      this.mediaUrlCache.delete(oldestKey)
      if (oldestUrl !== undefined) {
        this.decodedMediaUrls.delete(oldestUrl)
        if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(oldestUrl)
      }
    }
    return url
  }

  private clearMediaCache() {
    if (typeof URL.revokeObjectURL === "function") {
      for (const url of this.mediaUrlCache.values()) URL.revokeObjectURL(url)
    }
    this.mediaUrlCache.clear()
    this.mediaInFlight.clear()
    this.decodedMediaUrls.clear()
    this.contentBlobCache.clear()
    this.contentBlobInFlight.clear()
    this.contentBlobBytes = 0
    this.artifactBundleCache.clear()
    this.artifactBundleInFlight.clear()
  }

  private webApiUrl(pathname: string, query?: Readonly<Record<string, string | undefined>>): URL {
    const url = new URL(this.state.serverUrl)
    url.protocol = url.protocol === "wss:" ? "https:" : "http:"
    url.pathname = pathname
    url.search = ""
    url.hash = ""
    if (query !== undefined) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) url.searchParams.set(key, value)
      }
    }
    return url
  }

  /** Performs an authenticated same-origin HTTP fetch against the web backend using the active owner token. */
  async fetchAuthed(path: string, init: RequestInit = {}): Promise<Response> {
    const token = this.access?.token
    if (token === undefined) throw new Error("not signed in")
    const base = new URL(this.state.serverUrl)
    base.protocol = base.protocol === "wss:" ? "https:" : "http:"
    const target = new URL(path, base.origin)
    if (target.origin !== base.origin) {
      throw new Error("cross-origin authenticated request refused")
    }
    const headers = new Headers(init.headers)
    headers.set("authorization", `Bearer ${token}`)
    return await fetch(target.href, { ...init, headers })
  }

  private async webApiJson<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    pathname: string,
    options?: {
      readonly query?: Readonly<Record<string, string | undefined>>
      readonly body?: unknown
    },
  ): Promise<T> {
    const token = this.access?.token
    if (token === undefined) throw new Error("not signed in")
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: "application/json" }
    if (options?.body !== undefined) headers["content-type"] = "application/json"
    const response = await fetch(this.webApiUrl(pathname, options?.query), {
      method,
      headers,
      ...(options?.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    })
    let parsed: unknown = null
    try {
      parsed = await response.json()
    } catch {
      parsed = null
    }
    if (!response.ok) {
      const obj = parsed !== null && typeof parsed === "object" ? (parsed as { code?: unknown; message?: unknown }) : null
      const code = typeof obj?.code === "string" ? obj.code : response.status === 409 ? "conflict" : undefined
      const message =
        typeof obj?.message === "string"
          ? obj.message
          : response.status === 401
            ? "sign in again"
            : `web request failed (${response.status})`
      throw Object.assign(new Error(message), code === undefined ? {} : { code })
    }
    return parsed as T
  }

  async refreshSessionArtifacts(sessionId: string): Promise<ReadonlyArray<ArtifactSummary>> {
    if (this.access === null || this.state.status !== "connected") return []
    const seq = (this.artifactsSeq.get(sessionId) ?? 0) + 1
    this.artifactsSeq.set(sessionId, seq)
    const generation = this.generation
    const { artifacts } = await this.webApiJson<{ readonly artifacts: ReadonlyArray<ArtifactSummary> }>(
      "GET",
      WEB_ARTIFACTS_PATH,
      { query: { sessionId, scope: "session" } },
    )
    if (this.generation !== generation || this.state.status !== "connected" || this.artifactsSeq.get(sessionId) !== seq) {
      return artifacts
    }
    const nextById = { ...this.state.artifactsById }
    const staleHydratedIds: Array<string> = []
    for (const item of artifacts) {
      nextById[item.id] = item
      const hydrated = this.state.artifactStatesById[item.id]
      if (hydrated !== undefined && item.stateVersion > hydrated.stateVersion) {
        staleHydratedIds.push(item.id)
      }
    }
    const sorted = [...artifacts].sort((a, b) => b.updatedAt - a.updatedAt)
    this.set({
      artifactsById: nextById,
      artifactsBySession: { ...this.state.artifactsBySession, [sessionId]: sorted },
    })
    for (const staleId of staleHydratedIds) {
      void this.getArtifactDetail(staleId).catch(() => {})
    }
    return sorted
  }

  async refreshSessionWindow(sessionId: string): Promise<SessionWindowState | null> {
    if (this.access === null || this.state.status !== "connected") return null
    const seq = (this.windowSeq.get(sessionId) ?? 0) + 1
    this.windowSeq.set(sessionId, seq)
    const generation = this.generation
    const { window } = await this.webApiJson<{ readonly window: SessionWindowState }>(
      "GET",
      `${WEB_SESSIONS_PATH}/${encodeURIComponent(sessionId)}/window`,
    )
    if (this.generation !== generation || this.state.status !== "connected" || this.windowSeq.get(sessionId) !== seq) {
      return window
    }
    const current = this.state.windowStates[sessionId]
    const next = applySessionWindowUpdate(current, window)
    if (next !== current) {
      this.set({ windowStates: { ...this.state.windowStates, [sessionId]: next } })
    }
    return next
  }

  async getArtifactDetail(artifactId: string, includeSource = false): Promise<ArtifactDetail> {
    const { artifact } = await this.webApiJson<{ readonly artifact: ArtifactDetail }>(
      "GET",
      `${WEB_ARTIFACTS_PATH}/${encodeURIComponent(artifactId)}`,
      includeSource ? { query: { includeSource: "true" } } : undefined,
    )
    const { state, sourceCode: _source, ...summary } = artifact
    const existingState = this.state.artifactStatesById[artifact.id]
    const nextState: ArtifactRuntimeState =
      existingState !== undefined && existingState.stateVersion > artifact.stateVersion
        ? existingState
        : { state, stateVersion: artifact.stateVersion, updatedAt: artifact.updatedAt }
    this.set({
      artifactsById: { ...this.state.artifactsById, [artifact.id]: summary },
      artifactStatesById: { ...this.state.artifactStatesById, [artifact.id]: nextState },
    })
    return artifact
  }

  async setSessionWindow(
    sessionId: string,
    isOpen: boolean,
    activeTarget: SessionWindowTarget | null,
  ): Promise<SessionWindowState> {
    const { window } = await this.webApiJson<{ readonly window: SessionWindowState }>(
      "PUT",
      `${WEB_SESSIONS_PATH}/${encodeURIComponent(sessionId)}/window`,
      { body: { isOpen, activeTarget } },
    )
    const current = this.state.windowStates[sessionId]
    const next = applySessionWindowUpdate(current, window)
    if (next !== current) {
      this.set({ windowStates: { ...this.state.windowStates, [sessionId]: next } })
    }
    return next
  }

  async setArtifactState(
    artifactId: string,
    mode: "replace" | "patch",
    state: unknown,
    expectedStateVersion?: number,
  ): Promise<{ readonly artifactId: string; readonly state: unknown; readonly stateVersion: number; readonly updatedAt: number }> {
    const updated = await this.webApiJson<{
      readonly artifactId: string
      readonly state: unknown
      readonly stateVersion: number
      readonly updatedAt: number
    }>("PUT", `${WEB_ARTIFACTS_PATH}/${encodeURIComponent(artifactId)}/state`, {
      body: {
        mode,
        state,
        ...(expectedStateVersion === undefined ? {} : { expectedStateVersion }),
      },
    })
    const existingState = this.state.artifactStatesById[artifactId]
    if (existingState === undefined || updated.stateVersion >= existingState.stateVersion) {
      this.set({
        artifactStatesById: {
          ...this.state.artifactStatesById,
          [artifactId]: {
            state: updated.state,
            stateVersion: updated.stateVersion,
            updatedAt: updated.updatedAt,
          },
        },
      })
    }
    return updated
  }

  async emitArtifactEvent(input: {
    readonly sessionId: string
    readonly artifactId: string
    readonly submissionId: string
    readonly eventType: string
    readonly summary: string
    readonly payload: unknown
  }): Promise<{ readonly inputId: string; readonly notificationId: string; readonly deduplicated: boolean }> {
    return await this.webApiJson<{
      readonly inputId: string
      readonly notificationId: string
      readonly deduplicated: boolean
    }>("POST", `${WEB_ARTIFACTS_PATH}/${encodeURIComponent(input.artifactId)}/events`, {
      body: {
        sessionId: input.sessionId,
        submissionId: input.submissionId,
        eventType: input.eventType,
        summary: input.summary,
        payload: input.payload,
      },
    })
  }

  async linkArtifact(sessionId: string, artifactId: string): Promise<ArtifactSummary> {
    const { artifact } = await this.webApiJson<{ readonly artifact: ArtifactSummary; readonly newlyLinked: boolean }>(
      "POST",
      `${WEB_SESSIONS_PATH}/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/link`,
    )
    const existingList = this.state.artifactsBySession[sessionId] ?? []
    const nextList = [artifact, ...existingList.filter((item) => item.id !== artifact.id)].sort(
      (a, b) => b.updatedAt - a.updatedAt,
    )
    this.set({
      artifactsById: { ...this.state.artifactsById, [artifact.id]: artifact },
      artifactsBySession: { ...this.state.artifactsBySession, [sessionId]: nextList },
    })
    return artifact
  }

  async unlinkArtifact(sessionId: string, artifactId: string): Promise<boolean> {
    const { unlinked } = await this.webApiJson<{ readonly artifactId: string; readonly unlinked: boolean }>(
      "DELETE",
      `${WEB_SESSIONS_PATH}/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/link`,
    )
    const existingList = this.state.artifactsBySession[sessionId] ?? []
    this.set({
      artifactsBySession: {
        ...this.state.artifactsBySession,
        [sessionId]: existingList.filter((item) => item.id !== artifactId),
      },
    })
    return unlinked
  }

  async deleteArtifact(artifactId: string): Promise<boolean> {
    const { deleted } = await this.webApiJson<{ readonly artifactId: string; readonly deleted: boolean }>(
      "DELETE",
      `${WEB_ARTIFACTS_PATH}/${encodeURIComponent(artifactId)}`,
    )
    const nextById = { ...this.state.artifactsById }
    delete nextById[artifactId]
    const nextStates = { ...this.state.artifactStatesById }
    delete nextStates[artifactId]
    const nextBySession: Record<string, ReadonlyArray<ArtifactSummary>> = {}
    for (const [sid, list] of Object.entries(this.state.artifactsBySession)) {
      nextBySession[sid] = list.filter((item) => item.id !== artifactId)
    }
    this.set({
      artifactsById: nextById,
      artifactStatesById: nextStates,
      artifactsBySession: nextBySession,
    })
    return deleted
  }

  /** Fetches compiled ESM bytes for one artifact revision with owner bearer auth, cached in memory. */
  async downloadArtifactBundle(artifactId: string, revision: number): Promise<Uint8Array> {
    const cacheKey = `${artifactId}:${revision}`
    const cached = this.artifactBundleCache.get(cacheKey)
    if (cached !== undefined) {
      this.artifactBundleCache.delete(cacheKey)
      this.artifactBundleCache.set(cacheKey, cached)
      return cached
    }
    const inFlight = this.artifactBundleInFlight.get(cacheKey)
    if (inFlight !== undefined) return await inFlight
    const token = this.access?.token
    if (token === undefined) throw new Error("not signed in")
    const generation = this.generation
    const url = this.webApiUrl(webArtifactBundlePath(artifactId, revision))
    const pending = fetch(url, { headers: { authorization: `Bearer ${token}` } })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(
            response.status === 401
              ? "sign in again"
              : response.status === 404
                ? "artifact bundle not found"
                : `artifact bundle download failed (${response.status})`,
          )
        }
        const bytes = new Uint8Array(await response.arrayBuffer())
        if (this.generation === generation) {
          this.artifactBundleCache.set(cacheKey, bytes)
          while (this.artifactBundleCache.size > 32) {
            const oldest = this.artifactBundleCache.keys().next().value
            if (oldest === undefined || oldest === cacheKey) break
            this.artifactBundleCache.delete(oldest)
          }
        }
        return bytes
      })
      .finally(() => {
        if (this.artifactBundleInFlight.get(cacheKey) === pending) {
          this.artifactBundleInFlight.delete(cacheKey)
        }
      })
    this.artifactBundleInFlight.set(cacheKey, pending)
    return await pending
  }

  private warmDecodedImage(url: string) {
    if (typeof Image === "undefined" || this.decodedMediaUrls.has(url)) return
    this.decodedMediaUrls.add(url)
    const image = new Image()
    image.decoding = "async"
    image.src = url
    if (typeof image.decode === "function") void image.decode().catch(() => {})
  }

  /** Returns the cached object URL for retained media if already loaded, refreshing its LRU position. */
  cachedMediaUrl(sessionId: string, contentId: string, referenceId: string): string | null {
    const key = this.mediaKey(sessionId, contentId, referenceId)
    const url = this.mediaUrlCache.get(key)
    if (url === undefined) return null
    this.mediaUrlCache.delete(key)
    this.mediaUrlCache.set(key, url)
    return url
  }

  /** Seeds the retained media cache directly from a local Blob so previews render without a refetch. */
  seedMediaBlob(sessionId: string, contentId: string, referenceId: string, blob: Blob): string | null {
    const key = this.mediaKey(sessionId, contentId, referenceId)
    this.putContentBlob(key, blob)
    const cached = this.cachedMediaUrl(sessionId, contentId, referenceId)
    if (cached !== null) return cached
    if (typeof URL.createObjectURL !== "function") return null
    const url = this.putMediaUrl(key, URL.createObjectURL(blob))
    if (isDisplayableImage(blob.type)) this.warmDecodedImage(url)
    return url
  }

  /** Loads and caches an object URL for retained media, deduplicating concurrent requests. */
  loadMediaUrl(sessionId: string, contentId: string, referenceId: string): Promise<string> {
    const cached = this.cachedMediaUrl(sessionId, contentId, referenceId)
    if (cached !== null) return Promise.resolve(cached)
    const key = this.mediaKey(sessionId, contentId, referenceId)
    const existing = this.mediaInFlight.get(key)
    if (existing !== undefined) return existing
    const generation = this.generation
    const pending = this.downloadContent(sessionId, contentId, referenceId)
      .then((blob) => {
        if (this.generation !== generation) throw new Superseded()
        const already = this.cachedMediaUrl(sessionId, contentId, referenceId)
        if (already !== null) return already
        return this.putMediaUrl(key, URL.createObjectURL(blob))
      })
      .finally(() => {
        if (this.mediaInFlight.get(key) === pending) this.mediaInFlight.delete(key)
      })
    this.mediaInFlight.set(key, pending)
    return pending
  }

  /** Preloads and decodes recent displayable images for a session so view toggles paint immediately. */
  preloadImageMedia(sessionId: string, refs: ReadonlyArray<MediaRef>) {
    const unique: Array<MediaRef> = []
    const seen = new Set<string>()
    for (let i = refs.length - 1; i >= 0 && unique.length < MAX_PRELOAD_IMAGES; i--) {
      const ref = refs[i]!
      if (!isDisplayableImage(ref.mediaType)) continue
      const key = this.mediaKey(sessionId, ref.contentId, ref.referenceId)
      if (seen.has(key)) continue
      seen.add(key)
      unique.push(ref)
    }
    for (const ref of unique) {
      const cached = this.cachedMediaUrl(sessionId, ref.contentId, ref.referenceId)
      if (cached !== null) {
        this.warmDecodedImage(cached)
        continue
      }
      void this.loadMediaUrl(sessionId, ref.contentId, ref.referenceId)
        .then((url) => this.warmDecodedImage(url))
        .catch(() => {})
    }
  }

  /** Removes the turn `runId` and every later one, then reruns its input, or `text` instead. */
  async rewind(runId: string, text?: string, operationId = crypto.randomUUID(), selection?: SelectionPatch) {
    const sessionId = this.activeId()
    const requested = selection ?? this.state.requestedSelections[sessionId]
    const inspected = await this.call("session.history.inspect", { sessionId, runId })
    if (inspected.target === null || !inspected.target.rewindEligible) {
      throw new Error("the turn is no rewind point")
    }
    await this.call("session.rewind", {
      sessionId,
      runId,
      historyScope: inspected.scope.token,
      operationId,
      ...(text === undefined ? {} : { text }),
      ...(requested === undefined ? {} : { selection: requested }),
    })
    if (requested !== undefined && this.state.requestedSelections[sessionId] === requested) {
      const requestedSelections = { ...this.state.requestedSelections }
      delete requestedSelections[sessionId]
      this.set({ requestedSelections })
    }
  }

  /** Copies the open session through the turn `runId` into a new session and opens it seamlessly. */
  async fork(
    runId: string,
    operationId = crypto.randomUUID(),
    onBeforeSwitch?: (session: SessionSummary) => void,
  ) {
    const sessionId = this.activeId()
    const inspected = await this.call("session.history.inspect", { sessionId, runId })
    if (inspected.target === null || !inspected.target.forkEligible) {
      throw new Error("the turn is no fork point")
    }
    const { session } = await this.call("session.fork", {
      sessionId,
      runId,
      historyScope: inspected.scope.token,
      operationId,
    })
    this.upsert(session)
    const connection = this.connection
    if (connection !== null && this.state.status === "connected") {
      // Pre-populate projection, semantic history, and observation before switching activeSessionId
      // so the UI transitions in a single render without an empty frame, composer unmount, or reload.
      await Promise.all([
        this.subscribe(connection, session.id, { skipDeferredRefresh: true }),
        this.reloadSemantic(session.id).catch(() => {}),
        this.observe(session.id).catch(() => {}),
      ])
      if (this.state.activeSessionId === sessionId) {
        onBeforeSwitch?.(session)
        this.set({ activeSessionId: session.id, error: null })
        void connection.request("session.unsubscribe", { sessionId }).catch(() => {})
        this.scheduleTimelinesRefresh(session.id)
        this.scheduleTitleViewRefresh(session.id)
        void this.refreshSessionArtifacts(session.id).catch(() => {})
        void this.refreshSessionWindow(session.id).catch(() => {})
      }
      return session
    }
    onBeforeSwitch?.(session)
    await this.open(session.id)
    return session
  }
}
