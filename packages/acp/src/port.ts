import type {
  MethodName,
  ParamsOf,
  PermissionAnswer,
  ResultOf,
  RetainedAttachmentRef,
  SelectionPatch,
  SessionEvent,
} from "@ashe-agent/protocol"

/** Server-pushed action execution request forwarded from the harness WebSocket. */
export interface AcpActionRequest {
  readonly actionId: string
  readonly sessionId: string
  readonly name: string
  readonly arguments: unknown
}

/** Server-pushed action cancellation notice forwarded from the harness WebSocket. */
export interface AcpActionCancelNotice {
  readonly actionId: string
  readonly sessionId: string
  readonly reason: string
}

/** Listener callbacks registered by the ACP server on its harness transport port. */
export interface AcpHarnessListeners {
  readonly onEvent: (event: SessionEvent) => void
  readonly onAction: (action: AcpActionRequest) => void
  readonly onActionCancel: (notice: AcpActionCancelNotice) => void
  readonly onClose: (code: number, reason: string) => void
}

/** Attachment payload extracted from ACP prompt blocks for upload to the harness. */
export interface AcpBinaryAttachment {
  readonly fileName: string
  readonly mediaType: string
  readonly bytes: Uint8Array
}

/** Narrow harness client boundary used by `@ashe-agent/acp`. */
export interface AcpHarnessPort {
  readonly connected: boolean
  rpc<M extends MethodName>(method: M, params: ParamsOf<M>, timeoutMs?: number): Promise<ResultOf<M>>
  uploadAttachment?(draftId: string, attachment: AcpBinaryAttachment): Promise<RetainedAttachmentRef>
  subscribeListeners(listeners: AcpHarnessListeners): () => void
  exportSessionArtifacts?(sessionId: string, events: ReadonlyArray<SessionEvent>, meta: AcpSessionArtifactMeta): Promise<void>
}

export interface AcpSessionArtifactMeta {
  readonly sessionId: string
  readonly retries: number
  readonly elapsedSec: number
  readonly error: string | null
}

/** Permission handling policy for `permission.decide` actions during ACP turns. */
export type AcpPermissionPolicy = "ask" | PermissionAnswer

/** Question handling policy for `questions.answer` actions during ACP turns. */
export type AcpQuestionPolicy = "surface" | "skip" | "fail"

export interface AcpRetryOptions {
  readonly maxConsecutiveRetries: number
  readonly initialDelayMs?: number
  readonly maxDelayMs?: number
  readonly totalMultiplier?: number
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  readonly random?: () => number
}

export interface CreateAcpAgentOptions {
  readonly port: AcpHarnessPort
  readonly version: string
  readonly defaultSelection?: SelectionPatch
  readonly permissionPolicy?: AcpPermissionPolicy
  readonly questionPolicy?: AcpQuestionPolicy
  readonly turnTimeoutSec?: number
  readonly retry?: AcpRetryOptions
  readonly onDiagnostic?: (message: string) => void
}
