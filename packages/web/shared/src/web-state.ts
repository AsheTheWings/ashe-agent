import type { ArtifactCommandResult, ArtifactSummary, SessionWindowState } from "./artifacts.ts"

/**
 * The built-in web state protocol. Versions guard saved browser data and
 * the WebSocket handshake; the harness protocol remains separately owned.
 */
export const WEB_PROTOCOL_VERSION = 3 as const
export const WEB_STATE_PATH = "/v1/web-state"
export const WEB_IDENTITY_PATH = "/v1/web/identity"
export const WEB_HEALTH_PATH = "/v1/web/health"
export const WEB_DIAGNOSTICS_PATH = "/v1/web/diagnostics"

export type WebOrganizationPatch = {
  readonly pinned?: boolean
  readonly filed?: boolean
  readonly snoozedUntil?: number | null
  readonly optedOut?: boolean
}

export type WebField = keyof WebOrganizationPatch

export type WebCommand =
  | {
      readonly kind: "organization.set"
      readonly operationId: string
      readonly sessionId: string
      readonly patch: WebOrganizationPatch
      /** Set when the client saw this exact observed row; a mismatch refuses the command. */
      readonly expectedRevision?: number
    }
  | {
      readonly kind: "read.set"
      readonly operationId: string
      readonly sessionId: string
      readonly unread: boolean
      /** Required when marking read; mark-unread advances the generation. */
      readonly generation?: number
    }
  | {
      readonly kind: "file.manual"
      readonly operationId: string
      readonly sessionId: string
      /** The freshly reconciled source cursor the caller acted on. */
      readonly observedCursor: number
      readonly observedRevision: number
    }
  | {
      readonly kind: "undo"
      readonly operationId: string
      readonly undoOf: string
    }

export type WebSessionState = {
  readonly sessionId: string
  readonly pinned: boolean
  readonly filed: boolean
  readonly snoozedUntil: number | null
  readonly unread: boolean
  readonly readGeneration: number
  readonly working: boolean
  readonly needsHuman: boolean
  readonly available: boolean
  readonly lastActivityAt: number
  readonly lastSubmissionAt: number
  readonly lastReturnAt: number
  readonly sourceCursor: number
  readonly optedOut: boolean
  /** The row's revision; an operation returns the revision it produced. */
  readonly revision: number
}

export type WebSnapshot = {
  readonly type: "web.snapshot"
  readonly protocolVersion: number
  readonly revision: number
  readonly principal: string
  readonly harnessId: string
  readonly sessions: ReadonlyArray<WebSessionState>
}

export type WebReceipt = {
  readonly type: "web.receipt"
  readonly operationId: string
  readonly outcome: "confirmed" | "rejected" | "uncertain"
  readonly revision: number
  readonly changed: ReadonlyArray<WebSessionState>
  readonly message?: string
}

export type WebUpdate = {
  readonly type: "web.update"
  readonly revision: number
  readonly changed: ReadonlyArray<WebSessionState>
}

export type WebFailure = {
  readonly type: "web.error"
  readonly code: string
  readonly message: string
}

export type WebArtifactLinked = {
  readonly type: "web.artifact.linked"
  readonly sessionId: string
  readonly artifact: ArtifactSummary
}

export type WebArtifactUnlinked = {
  readonly type: "web.artifact.unlinked"
  readonly sessionId: string
  readonly artifactId: string
  readonly reason: "unlinked" | "deleted"
}

export type WebArtifactUpdated = {
  readonly type: "web.artifact.updated"
  readonly sessionIds: ReadonlyArray<string>
  readonly artifact: ArtifactSummary
  readonly revisionChanged: boolean
  readonly networkAllowlistChanged: boolean
}

export type WebArtifactStateUpdated = {
  readonly type: "web.artifact.state"
  readonly sessionIds: ReadonlyArray<string>
  readonly artifactId: string
  readonly state: unknown
  readonly stateVersion: number
  readonly updatedAt: number
}

export type WebWindowUpdated = {
  readonly type: "web.window.updated"
  readonly window: SessionWindowState
}

export type WebArtifactCommand = {
  readonly type: "web.artifact.command"
  readonly requestId: string
  readonly sessionId: string
  readonly artifactId: string
  readonly command: string
  readonly args: unknown
}

export type WebArtifactCommandCancel = {
  readonly type: "web.artifact.command.cancel"
  readonly requestId: string
  readonly reason: string
}

export type WebChessUpdated = {
  readonly type: "web.chess.updated"
  readonly gameId: string
  readonly sessionId: string | null
  readonly revision: number
  readonly updatedAt: number
  readonly reason: string
}

/** Browser messages: authenticate first, then send commands, mount presence, or command results. */
export type WebClientMessage =
  | { readonly type: "web.authenticate"; readonly token: string; readonly protocolVersion: number }
  | { readonly type: "web.command"; readonly command: WebCommand }
  | { readonly type: "web.snapshot" }
  | { readonly type: "web.operation"; readonly operationId: string }
  | { readonly type: "web.ping" }
  | { readonly type: "web.artifact.mount"; readonly sessionId: string; readonly artifactId: string }
  | { readonly type: "web.artifact.unmount"; readonly sessionId: string; readonly artifactId: string }
  | { readonly type: "web.artifact.command.result"; readonly requestId: string; readonly result: ArtifactCommandResult }

export type WebServerMessage =
  | WebSnapshot
  | WebReceipt
  | WebUpdate
  | WebFailure
  | WebArtifactLinked
  | WebArtifactUnlinked
  | WebArtifactUpdated
  | WebArtifactStateUpdated
  | WebWindowUpdated
  | WebArtifactCommand
  | WebArtifactCommandCancel
  | WebChessUpdated

export type WebIdentity = {
  readonly principal: string
  readonly harnessId: string
  readonly credentialExpiresAt: number | null
}

export type DiagnosticRecord = {
  readonly name: string
  readonly timeUnixNano?: string
  readonly attributes: Readonly<Record<string, string | number | boolean>>
  readonly body?: string
}
