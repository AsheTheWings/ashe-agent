import { Redacted } from "effect"
import { endSpan, startSpan, type WebErrorClass as ErrorClass } from "../telemetry/signals.ts"
import { validateArtifactNetworkAllowlist } from "@ashe-agent/web-shared/artifact-network"
import {
  parseSessionWindowTarget,
  type ArtifactCommandDeclaration,
  type ArtifactCommandResult,
  type ArtifactDetail,
  type ArtifactSummary,
  type SessionWindowState,
  type SessionWindowTarget,
} from "@ashe-agent/web-shared/artifacts"
import type { WebServerMessage } from "@ashe-agent/web-shared/web-state"
import { ArtifactCompileError, type ArtifactCompilerPort } from "./compiler.ts"
import { ArtifactRateLimiter } from "./rate-limit.ts"
import { ArtifactStoreError, type WebArtifactStore } from "./store.ts"

export type WebArtifactServiceErrorCode =
  | "not_found"
  | "conflict"
  | "invalid"
  | "limit"
  | "rate_limited"
  | "unavailable"

export class WebArtifactServiceError extends Error {
  constructor(
    readonly code: WebArtifactServiceErrorCode,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message)
    this.name = "WebArtifactServiceError"
  }
}

export type NotifySessionFn = (params: {
  readonly sessionId: string
  readonly notificationId: string
  readonly heading: string
  readonly body: string
  readonly source?: string
}) => Promise<{ readonly inputId: string; readonly notificationId: string; readonly deduplicated: boolean }>

export type DispatchClientCommandFn = (input: {
  readonly sessionId: string
  readonly artifactId: string
  readonly command: string
  readonly args: unknown
  readonly signal: AbortSignal
}) => Promise<ArtifactCommandResult>

export type WebArtifactServiceOptions = {
  readonly store: WebArtifactStore
  readonly compiler: ArtifactCompilerPort | null
  readonly harnessUrl: string
  readonly observerToken: string | Redacted.Redacted<string>
  readonly maxStateBytes: number
  readonly now: () => number
  readonly broadcast: (message: WebServerMessage) => void
  readonly notifySession: NotifySessionFn
  readonly dispatchClientCommand: DispatchClientCommandFn
  readonly rateLimits?: {
    readonly eventMinIntervalMs?: number
    readonly eventWindowMs?: number
    readonly eventMaxInWindow?: number
    readonly stateMinIntervalMs?: number
    readonly stateWindowMs?: number
    readonly stateMaxInWindow?: number
  }
}

const MAX_NOTIFY_BODY_BYTES = 16 * 1024
const MAX_SEEN_SUBMISSIONS = 1_024

const harnessHttpOrigin = (harnessUrl: string): string => {
  const url = new URL(harnessUrl)
  url.protocol = url.protocol === "wss:" ? "https:" : "http:"
  return url.origin
}

const errorClassForStore = (error: ArtifactStoreError): ErrorClass => {
  if (error.code === "not_found") return "not_found"
  if (error.code === "conflict") return "conflict"
  return "invalid_input"
}

const errorClassForCompile = (error: ArtifactCompileError): ErrorClass => {
  if (error.kind === "timeout") return "artifact_bundle_timeout"
  if (error.kind === "limit" || error.kind === "output") return "artifact_bundle_limit"
  if (error.kind === "canceled") return "canceled"
  return "artifact_bundle_failed"
}

const sanitizeHeading = (value: string): string => {
  const clean = value.replace(/[\r\n]+/g, " ").trim()
  const chars = [...clean]
  return chars.length <= 128 ? clean : `${chars.slice(0, 127).join("")}…`
}

/**
 * Orchestrates Web-owned custom TSX Artifacts, Secondary Window synchronization,
 * Harness document validation, live client command dispatch, and `session.notify`
 * wake-up forwarding.
 */
export class WebArtifactService {
  private readonly eventLimiter: ArtifactRateLimiter
  private readonly stateLimiter: ArtifactRateLimiter
  private readonly seenEventSubmissions = new Map<string, { readonly inputId: string; readonly notificationId: string }>()

  constructor(private readonly options: WebArtifactServiceOptions) {
    this.eventLimiter = new ArtifactRateLimiter({
      minIntervalMs: options.rateLimits?.eventMinIntervalMs ?? 1_500,
      windowMs: options.rateLimits?.eventWindowMs ?? 30_000,
      maxInWindow: options.rateLimits?.eventMaxInWindow ?? 5,
      now: options.now,
    })
    this.stateLimiter = new ArtifactRateLimiter({
      minIntervalMs: options.rateLimits?.stateMinIntervalMs ?? 50,
      windowMs: options.rateLimits?.stateWindowMs ?? 10_000,
      maxInWindow: options.rateLimits?.stateMaxInWindow ?? 40,
      now: options.now,
    })
  }

  get maxStateBytes(): number {
    return this.options.maxStateBytes
  }

  private observerBearer(): string {
    return typeof this.options.observerToken === "string"
      ? this.options.observerToken
      : Redacted.value(this.options.observerToken)
  }

  /** Verifies whether a retained document is available, confirmed missing, or transiently unreachable in Harness. */
  async validateDocumentTarget(
    sessionId: string,
    contentId: string,
    referenceId: string,
    bearerToken?: string,
  ): Promise<"available" | "missing" | "error"> {
    const token = bearerToken ?? this.observerBearer()
    const base = harnessHttpOrigin(this.options.harnessUrl)
    const url = `${base}/v1/content/${encodeURIComponent(sessionId)}/${encodeURIComponent(contentId)}/${encodeURIComponent(referenceId)}`
    try {
      const response = await fetch(url, {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000),
      })
      await response.body?.cancel().catch(() => {})
      if (response.ok) return "available"
      if (response.status === 404 || response.status === 409) return "missing"
      return "error"
    } catch {
      return "error"
    }
  }

  /** Re-validates an active `document` window target after Harness emits `SESSION_REWOUND`. */
  async reconcileRewoundWindow(sessionId: string): Promise<SessionWindowState | null> {
    const current = this.options.store.windowState(sessionId)
    if (current.activeTarget === null || current.activeTarget.kind !== "document") return null
    const status = await this.validateDocumentTarget(
      sessionId,
      current.activeTarget.contentId,
      current.activeTarget.referenceId,
    )
    if (status !== "missing") return null
    const cleared = this.options.store.clearDocumentTargetIfRevisionMatches(
      sessionId,
      current.revision,
      this.options.now(),
    )
    if (cleared !== null) {
      this.options.broadcast({ type: "web.window.updated", window: cleared })
    }
    return cleared
  }

  private async compileSource(sourceCode: string, signal: AbortSignal) {
    if (this.options.compiler === null) {
      throw new ArtifactCompileError("unsupported", "artifact compiler worker is not configured")
    }
    return await this.options.compiler.compile({ sourceCode, signal })
  }

  async createCustom(
    sessionId: string,
    input: {
      readonly title: string
      readonly description: string
      readonly sourceCode: string
      readonly initialState: unknown
      readonly commands: ReadonlyArray<ArtifactCommandDeclaration>
      readonly networkAllowlist: ReadonlyArray<string>
      readonly open: boolean
    },
    signal: AbortSignal,
  ): Promise<{ readonly artifact: ArtifactSummary; readonly window: SessionWindowState | null }> {
    const span = startSpan("ashe_agent.artifact.operation", {
      "ashe_agent.artifact.operation": "create",
      "ashe_agent.artifact.kind": "app",
      "ashe_agent.artifact.source": "custom",
    })
    try {
      const validated = validateArtifactNetworkAllowlist(input.networkAllowlist)
      if (!validated.ok) {
        endSpan(span, {}, "artifact_network_denied")
        throw new WebArtifactServiceError(
          "invalid",
          `Invalid networkAllowlist origin ${JSON.stringify(validated.invalidOrigin)}: ${validated.reason}`,
        )
      }
      const compiled = await this.compileSource(input.sourceCode, signal)
      const now = this.options.now()
      const artifact = this.options.store.createCustom({
        title: input.title,
        description: input.description,
        sourceCode: input.sourceCode,
        bundleBytes: compiled.bytes,
        initialState: input.initialState,
        commands: input.commands,
        networkAllowlist: validated.origins,
        linkSessionId: sessionId,
        maxStateBytes: this.options.maxStateBytes,
        now,
      })
      this.options.broadcast({ type: "web.artifact.linked", sessionId, artifact })
      let window: SessionWindowState | null = null
      if (input.open) {
        window = this.options.store.setWindowState(
          sessionId,
          true,
          { kind: "app", artifactId: artifact.id },
          this.options.now(),
        )
        this.options.broadcast({ type: "web.window.updated", window })
      }
      endSpan(span, {})
      return { artifact, window }
    } catch (error) {
      if (!(error instanceof WebArtifactServiceError)) {
        const errorClass: ErrorClass =
          error instanceof ArtifactCompileError
            ? errorClassForCompile(error)
            : error instanceof ArtifactStoreError
              ? errorClassForStore(error)
              : "internal"
        endSpan(span, {}, errorClass)
      }
      throw error
    }
  }

  async updateDefinition(
    input: {
      readonly artifactId: string
      readonly title?: string
      readonly description?: string
      readonly sourceCode?: string
      readonly commands?: ReadonlyArray<ArtifactCommandDeclaration>
      readonly networkAllowlist?: ReadonlyArray<string>
    },
    signal: AbortSignal,
  ): Promise<{
    readonly artifact: ArtifactSummary
    readonly revisionChanged: boolean
    readonly networkAllowlistChanged: boolean
  }> {
    const span = startSpan("ashe_agent.artifact.operation", {
      "ashe_agent.artifact.operation": "update",
      "ashe_agent.artifact.kind": "app",
      "ashe_agent.artifact.source": "custom",
    })
    let ended = false
    try {
      this.options.store.get(input.artifactId)
      let validatedOrigins: ReadonlyArray<string> | undefined
      if (input.networkAllowlist !== undefined) {
        const validated = validateArtifactNetworkAllowlist(input.networkAllowlist)
        if (!validated.ok) {
          endSpan(span, {}, "artifact_network_denied")
          ended = true
          throw new WebArtifactServiceError(
            "invalid",
            `Invalid networkAllowlist origin ${JSON.stringify(validated.invalidOrigin)}: ${validated.reason}`,
          )
        }
        validatedOrigins = validated.origins
      }
      const compiled =
        input.sourceCode === undefined ? undefined : await this.compileSource(input.sourceCode, signal)
      const updated = this.options.store.updateDefinition({
        artifactId: input.artifactId,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.sourceCode === undefined ? {} : { sourceCode: input.sourceCode }),
        ...(compiled === undefined ? {} : { bundleBytes: compiled.bytes }),
        ...(input.commands === undefined ? {} : { commands: input.commands }),
        ...(validatedOrigins === undefined ? {} : { networkAllowlist: validatedOrigins }),
        now: this.options.now(),
      })
      const sessionIds = this.options.store.linkedSessions(input.artifactId)
      this.options.broadcast({
        type: "web.artifact.updated",
        sessionIds,
        artifact: updated.artifact,
        revisionChanged: updated.revisionChanged,
        networkAllowlistChanged: updated.networkAllowlistChanged,
      })
      endSpan(span, {})
      ended = true
      return updated
    } catch (error) {
      if (!ended) {
        const errorClass: ErrorClass =
          error instanceof ArtifactCompileError
            ? errorClassForCompile(error)
            : error instanceof ArtifactStoreError
              ? errorClassForStore(error)
              : "internal"
        endSpan(span, {}, errorClass)
      }
      throw error
    }
  }

  get(artifactId: string, includeSource = false): ArtifactDetail {
    return this.options.store.get(artifactId, { includeSource })
  }

  list(options: { readonly sessionId?: string; readonly scope?: "session" | "all" } = {}): ReadonlyArray<ArtifactSummary> {
    return this.options.store.list(options)
  }

  bundleBytes(artifactId: string, revision: number) {
    return this.options.store.bundleBytes(artifactId, revision)
  }

  link(sessionId: string, artifactId: string): { readonly artifact: ArtifactSummary; readonly newlyLinked: boolean } {
    const result = this.options.store.link(sessionId, artifactId, this.options.now())
    if (result.newlyLinked) {
      this.options.broadcast({ type: "web.artifact.linked", sessionId, artifact: result.artifact })
    }
    return result
  }

  unlink(sessionId: string, artifactId: string): { readonly artifactId: string; readonly unlinked: boolean } {
    const result = this.options.store.unlink(sessionId, artifactId, this.options.now())
    if (result.unlinked) {
      this.options.broadcast({ type: "web.artifact.unlinked", sessionId, artifactId, reason: "unlinked" })
    }
    if (result.updatedWindow !== null) {
      this.options.broadcast({ type: "web.window.updated", window: result.updatedWindow })
    }
    return { artifactId, unlinked: result.unlinked }
  }

  getWindow(sessionId: string): SessionWindowState {
    return this.options.store.windowState(sessionId)
  }

  async setWindow(
    sessionId: string,
    isOpen: boolean,
    rawTarget: SessionWindowTarget | null,
    options: { readonly autoLinkApp?: boolean; readonly bearerToken?: string } = {},
  ): Promise<SessionWindowState> {
    const span = startSpan("ashe_agent.artifact.operation", {
      "ashe_agent.artifact.operation": "window",
      "ashe_agent.artifact.kind": "app",
    })
    try {
      let activeTarget: SessionWindowTarget | null = null
      if (rawTarget !== null) {
        const parsed = parseSessionWindowTarget(rawTarget)
        if (parsed === null) {
          throw new WebArtifactServiceError("invalid", "invalid Secondary Window target")
        }
        activeTarget = parsed
        if (parsed.kind === "app") {
          const artifact = this.options.store.get(parsed.artifactId)
          if (!this.options.store.isLinked(sessionId, artifact.id)) {
            if (options.autoLinkApp === true) {
              const linked = this.options.store.link(sessionId, artifact.id, this.options.now())
              if (linked.newlyLinked) {
                this.options.broadcast({ type: "web.artifact.linked", sessionId, artifact: linked.artifact })
              }
            } else {
              throw new WebArtifactServiceError(
                "invalid",
                `artifact ${artifact.id} is not linked to session ${sessionId}`,
              )
            }
          }
        } else if (parsed.kind === "document") {
          const status = await this.validateDocumentTarget(
            sessionId,
            parsed.contentId,
            parsed.referenceId,
            options.bearerToken,
          )
          if (status === "missing") {
            throw new WebArtifactServiceError(
              "not_found",
              `no available retained document ${parsed.contentId} (${parsed.referenceId}) in session ${sessionId}`,
            )
          }
          if (status !== "available") {
            throw new WebArtifactServiceError(
              "unavailable",
              `could not verify retained document ${parsed.contentId} (${parsed.referenceId}) with Harness`,
            )
          }
        }
      }
      const window = this.options.store.setWindowState(sessionId, isOpen, activeTarget, this.options.now())
      this.options.broadcast({ type: "web.window.updated", window })
      endSpan(span, {})
      return window
    } catch (error) {
      const errorClass: ErrorClass =
        error instanceof ArtifactStoreError
          ? errorClassForStore(error)
          : error instanceof WebArtifactServiceError
            ? error.code === "not_found"
              ? "not_found"
              : "invalid_input"
            : "internal"
      endSpan(span, {}, errorClass)
      throw error
    }
  }

  updateState(
    input: {
      readonly artifactId: string
      readonly mode: "replace" | "patch"
      readonly state: unknown
      readonly expectedStateVersion?: number
    },
    options: { readonly rateLimitKey?: string } = {},
  ): { readonly artifactId: string; readonly state: unknown; readonly stateVersion: number; readonly updatedAt: number } {
    const span = startSpan("ashe_agent.artifact.operation", {
      "ashe_agent.artifact.operation": "state",
      "ashe_agent.artifact.kind": "app",
    })
    let ended = false
    try {
      if (options.rateLimitKey !== undefined) {
        const rate = this.stateLimiter.check(options.rateLimitKey)
        if (!rate.allowed) {
          endSpan(span, {}, "artifact_rate_limited")
          ended = true
          throw new WebArtifactServiceError(
            "rate_limited",
            `artifact state update rate limit exceeded; retry after ${rate.retryAfterMs} ms`,
            rate.retryAfterMs,
          )
        }
      }
      const updated = this.options.store.updateState({
        artifactId: input.artifactId,
        mode: input.mode,
        state: input.state,
        ...(input.expectedStateVersion === undefined ? {} : { expectedStateVersion: input.expectedStateVersion }),
        maxStateBytes: this.options.maxStateBytes,
        now: this.options.now(),
      })
      const sessionIds = this.options.store.linkedSessions(input.artifactId)
      this.options.broadcast({
        type: "web.artifact.state",
        sessionIds,
        artifactId: updated.artifactId,
        state: updated.state,
        stateVersion: updated.stateVersion,
        updatedAt: updated.updatedAt,
      })
      endSpan(span, {})
      ended = true
      return updated
    } catch (error) {
      if (!ended) {
        const errorClass: ErrorClass =
          error instanceof ArtifactStoreError
            ? error.code === "conflict"
              ? "artifact_state_conflict"
              : error.code === "not_found"
                ? "not_found"
                : "invalid_input"
            : "internal"
        endSpan(span, {}, errorClass)
      }
      throw error
    }
  }

  async interactClient(
    sessionId: string,
    input: { readonly artifactId: string; readonly command: string; readonly args: unknown },
    signal: AbortSignal,
  ): Promise<ArtifactCommandResult> {
    const span = startSpan("ashe_agent.artifact.operation", {
      "ashe_agent.artifact.operation": "interact",
      "ashe_agent.artifact.kind": "app",
    })
    try {
      this.options.store.get(input.artifactId)
      const result = await this.options.dispatchClientCommand({
        sessionId,
        artifactId: input.artifactId,
        command: input.command,
        args: input.args,
        signal,
      })
      endSpan(span, {})
      return result
    } catch (error) {
      const errorClass: ErrorClass =
        error instanceof ArtifactStoreError && error.code === "not_found"
          ? "not_found"
          : signal.aborted
            ? "canceled"
            : "internal"
      endSpan(span, {}, errorClass)
      throw error
    }
  }

  async emitEvent(input: {
    readonly sessionId: string
    readonly artifactId: string
    readonly submissionId: string
    readonly eventType: string
    readonly summary: string
    readonly payload: unknown
  }): Promise<{ readonly inputId: string; readonly notificationId: string; readonly deduplicated: boolean }> {
    const span = startSpan("ashe_agent.artifact.operation", {
      "ashe_agent.artifact.operation": "event",
      "ashe_agent.artifact.kind": "app",
    })
    let ended = false
    try {
      if (input.sessionId.trim() === "") {
        throw new WebArtifactServiceError("invalid", "sessionId must not be empty")
      }
      const submissionId = input.submissionId.trim()
      if (submissionId === "" || submissionId.length > 128) {
        throw new WebArtifactServiceError("invalid", "submissionId must be between 1 and 128 characters")
      }
      const artifact = this.options.store.get(input.artifactId)
      if (!this.options.store.isLinked(input.sessionId, input.artifactId)) {
        throw new WebArtifactServiceError(
          "invalid",
          `artifact ${input.artifactId} is not linked to session ${input.sessionId}`,
        )
      }
      const eventType = input.eventType.trim()
      if (eventType === "" || eventType.length > 128) {
        throw new WebArtifactServiceError("invalid", "artifact eventType must be between 1 and 128 characters")
      }
      const summary = input.summary.trim()
      if (summary === "" || summary.length > 512) {
        throw new WebArtifactServiceError("invalid", "artifact event summary must be between 1 and 512 characters")
      }
      let payloadJson: string | undefined
      try {
        payloadJson = JSON.stringify(input.payload === undefined ? null : input.payload)
      } catch {
        throw new WebArtifactServiceError("invalid", "artifact event payload must be JSON-serializable")
      }
      if (typeof payloadJson !== "string") {
        throw new WebArtifactServiceError("invalid", "artifact event payload must be JSON-serializable")
      }
      const heading = sanitizeHeading(`Artifact event: ${artifact.title} (${eventType})`)
      const body = `Artifact: ${artifact.title} (${artifact.id})\nEvent: ${eventType}\nSummary: ${summary}\nPayload:\n${payloadJson}`
      if (Buffer.byteLength(body, "utf8") > MAX_NOTIFY_BODY_BYTES) {
        throw new WebArtifactServiceError("invalid", "artifact event payload exceeds the 16 KiB limit")
      }
      const dedupeKey = `${input.sessionId}:${submissionId}`
      const seen = this.seenEventSubmissions.get(dedupeKey)
      if (seen !== undefined) {
        endSpan(span, {})
        ended = true
        return { ...seen, deduplicated: true }
      }
      const rate = this.eventLimiter.check(`${input.sessionId}:${input.artifactId}`)
      if (!rate.allowed) {
        endSpan(span, {}, "artifact_rate_limited")
        ended = true
        throw new WebArtifactServiceError(
          "rate_limited",
          `artifact wake-up event rate limit exceeded; retry after ${rate.retryAfterMs} ms`,
          rate.retryAfterMs,
        )
      }
      const notified = await this.options.notifySession({
        sessionId: input.sessionId,
        notificationId: submissionId,
        heading,
        body,
        source: `artifact:${artifact.id}`.slice(0, 128),
      })
      if (this.seenEventSubmissions.size >= MAX_SEEN_SUBMISSIONS) {
        const oldest = this.seenEventSubmissions.keys().next().value
        if (oldest !== undefined) this.seenEventSubmissions.delete(oldest)
      }
      this.seenEventSubmissions.set(dedupeKey, {
        inputId: notified.inputId,
        notificationId: notified.notificationId,
      })
      endSpan(span, {})
      ended = true
      return notified
    } catch (error) {
      if (!ended) {
        const errorClass: ErrorClass =
          error instanceof ArtifactStoreError
            ? errorClassForStore(error)
            : error instanceof WebArtifactServiceError
              ? error.code === "not_found"
                ? "not_found"
                : error.code === "rate_limited"
                  ? "artifact_rate_limited"
                  : error.code === "unavailable"
                    ? "conflict"
                    : "invalid_input"
              : "internal"
        endSpan(span, {}, errorClass)
      }
      throw error
    }
  }

  delete(artifactId: string): { readonly artifactId: string; readonly deleted: boolean } {
    const span = startSpan("ashe_agent.artifact.operation", {
      "ashe_agent.artifact.operation": "delete",
      "ashe_agent.artifact.kind": "app",
    })
    try {
      const result = this.options.store.delete(artifactId, this.options.now())
      const suffix = `:${artifactId}`
      this.eventLimiter.deleteMatching((key) => key.endsWith(suffix))
      this.stateLimiter.deleteMatching((key) => key.endsWith(suffix))
      for (const sessionId of result.unlinkedSessionIds) {
        this.options.broadcast({ type: "web.artifact.unlinked", sessionId, artifactId, reason: "deleted" })
      }
      for (const window of result.updatedWindows) {
        this.options.broadcast({ type: "web.window.updated", window })
      }
      endSpan(span, {})
      return { artifactId, deleted: result.deleted }
    } catch (error) {
      endSpan(span, {}, "internal")
      throw error
    }
  }
}
