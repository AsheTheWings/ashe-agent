import { Schema } from "effect"
import {
  ActiveWorkflow,
  Activity,
  Count,
  Id,
  InputMode,
  MessageSender,
  Model,
  PreferredSettings,
  ProtocolVersion,
  SelectionPatch,
  Sender,
  Seq,
  SessionSelection,
  SessionSummary,
  Timestamp,
  Title,
  TitleSettings,
} from "./shared.ts"
import { ActionDeclaration } from "./actions.ts"
import { ArtifactDetail, ArtifactSummary, SessionWindowState, SessionWindowTarget } from "./artifacts.ts"
import {
  ClientTitleRegistration,
  ClientToolDeclaration,
  ClientToolOutcome,
} from "./client-primitives.ts"
import { SessionEvent } from "./events.ts"
import {
  ApprovalGrant,
  PathCompletionResult,
  RetainedAttachmentRef,
  RetainedContent,
  StagePathResult,
  UploadStatus,
} from "./owner.ts"
import {
  CheckpointWindowSnapshot,
  CheckpointWindowSnapshotSummary,
  CheckpointWindowSummary,
  ModelCallUsage,
  ResolvedPermissionRule,
  SemanticEntry,
  SemanticHistory,
  SemanticPageEntry,
  SessionTimelines,
  Turn,
} from "./semantic.ts"

/** An object with no fields this protocol defines; unknown fields are ignored. */
const Empty = Schema.Record(Schema.String, Schema.Unknown)

const Tokens = Schema.Struct({
  accessToken: Schema.String,
  accessTokenExpiresAt: Timestamp,
  refreshToken: Schema.String,
  refreshTokenExpiresAt: Timestamp,
  principal: Sender,
})

const method = <P extends Schema.Top, R extends Schema.Top>(params: P, result: R) => ({ params, result })

/** Whether an accepted submission is still pending, has entered a turn, or was removed with its history. */
export const InputDisposition = Schema.Literals(["pending", "admitted", "removed"])

export type InputDisposition = typeof InputDisposition.Type

/** The durable correlation of one caller-owned submission with the input it accepted. */
export const InputReceipt = Schema.Struct({
  submissionId: Id,
  inputId: Id,
  disposition: InputDisposition,
  acceptedAt: Timestamp,
})

export type InputReceipt = typeof InputReceipt.Type

export const InputReceiptLookup = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("observed"), receipt: InputReceipt }),
  Schema.Struct({ kind: Schema.Literal("not_observed"), submissionId: Id }),
])

export type InputReceiptLookup = typeof InputReceiptLookup.Type

/** A target boundary an owner history action can address. */
export const HistoryTarget = Schema.Struct({
  runId: Id,
  position: Seq,
  userMessageIds: Schema.Array(Id),
  /** The turns a rewind of this boundary removes, this one included. */
  affectedTurnIds: Schema.Array(Id),
  /** Pending submissions a confirmed rewind removes. */
  pendingInputIds: Schema.Array(Id),
  rewindEligible: Schema.Boolean,
  forkEligible: Schema.Boolean,
})

export type HistoryTarget = typeof HistoryTarget.Type

/** A harness-issued confirmation scope for one history target and the state it displayed. */
export const MutationScope = Schema.Struct({
  token: Id,
  sessionId: Id,
  targetRunId: Schema.NullOr(Id),
  /** The canonical retained-history revision this token was issued against. */
  readRevision: Id,
  activeTurnId: Schema.NullOr(Id),
  pendingInputIds: Schema.Array(Id),
  contextActive: Schema.Boolean,
  restorePending: Schema.Boolean,
})

export type MutationScope = typeof MutationScope.Type

/** The durable result of one owner history operation, or an explicit unresolved state. */
export const HistoryOperationResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("observed"),
    operationId: Id,
    action: Schema.Literals(["rewind", "fork"]),
    status: Schema.Literal("succeeded"),
    result: Schema.Union([Schema.Struct({ runId: Id }), Schema.Struct({ sessionId: Id })]),
  }),
  Schema.Struct({
    kind: Schema.Literal("unresolved"),
    operationId: Id,
    action: Schema.Literals(["rewind", "fork"]),
  }),
  Schema.Struct({ kind: Schema.Literal("not_observed"), operationId: Id }),
])

export type HistoryOperationResult = typeof HistoryOperationResult.Type

/** One ordered pending owner input as observation exposes it. */
export const PendingInputObservation = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("user"),
    inputId: Id,
    submissionId: Schema.NullOr(Id),
    text: Schema.String,
    mode: InputMode,
    sender: MessageSender,
    attachments: Schema.Array(RetainedAttachmentRef),
    selection: Schema.NullOr(SelectionPatch),
  }),
  Schema.Struct({
    kind: Schema.Literal("developer"),
    inputId: Id,
    trigger: Schema.Literals(["notification", "continuation", "fork", "context"]),
    componentType: Schema.String,
    componentName: Schema.NullOr(Schema.String),
    heading: Schema.String,
  }),
])

export type PendingInputObservation = typeof PendingInputObservation.Type

/** Why an idle session's latest turn is eligible for retry. */
export const RetryReason = Schema.Literals(["failed", "cancelled", "interrupted"])

export type RetryReason = typeof RetryReason.Type

/** Coordinated execution and history eligibility, independent of presentation. */
export const ExecutionEligibility = Schema.Struct({
  activeTurnId: Schema.NullOr(Id),
  activity: Activity,
  canRetry: Schema.Boolean,
  retryReason: Schema.NullOr(RetryReason),
  canRewind: Schema.Boolean,
  canFork: Schema.Boolean,
  activeWorkflow: ActiveWorkflow,
  restorePending: Schema.Boolean,
})

export type ExecutionEligibility = typeof ExecutionEligibility.Type

/** A validated live action-interaction hint in an owner snapshot. */
export const ActionAttentionFact = Schema.Struct({
  actionId: Id,
  name: Id,
  runId: Schema.NullOr(Id),
  needsHumanInput: Schema.Literal(true),
})

export type ActionAttentionFact = typeof ActionAttentionFact.Type

/** A pending session-owned client action awaiting settlement by any owner connection. */
export const PendingActionObservation = Schema.Struct({
  actionId: Id,
  name: Id,
  runId: Schema.NullOr(Id),
  arguments: Schema.Unknown,
  needsHumanInput: Schema.Boolean,
})

export type PendingActionObservation = typeof PendingActionObservation.Type

/** Live state of the session's active checkpoint window. */
export const CheckpointWindowState = Schema.Struct({
  position: Seq,
  /** Current token size of the active checkpoint window. */
  checkpointWindowSize: Count,
  /** Configured maximum token size for the active model and title, or null without a model. */
  maxCheckpointWindowSize: Schema.NullOr(Count),
  /** Reserve below `maxCheckpointWindowSize` that triggers ContextManagement. */
  reserve: Count,
  latestSnapshotId: Schema.NullOr(Id),
})

export type CheckpointWindowState = typeof CheckpointWindowState.Type

/** Summed provider-reported token counts across retained model calls of a session; null when unreported. */
export const SessionProviderUsage = Schema.Struct({
  inputTokens: Schema.NullOr(Count),
  outputTokens: Schema.NullOr(Count),
  reasoningTokens: Schema.NullOr(Count),
  cachedTokens: Schema.NullOr(Count),
})

export type SessionProviderUsage = typeof SessionProviderUsage.Type

/** A coherent cursor-bound owner snapshot of pending work and eligibility. */
export const SessionObservation = Schema.Struct({
  sessionId: Id,
  /** Canonical facts revision; it changes with pending input, history or selection. */
  revision: Id,
  /** The last persisted event this snapshot includes. */
  cursor: Count,
  selection: SessionSelection,
  activeSelection: Schema.NullOr(SessionSelection),
  /** Remembered per-title settings for this session, keyed by title key. */
  titleSettings: Schema.Record(Schema.String, TitleSettings),
  pending: Schema.Array(PendingInputObservation),
  execution: ExecutionEligibility,
  userTurnIds: Schema.Array(Id),
  checkpointWindow: CheckpointWindowState,
  providerUsage: SessionProviderUsage,
  attention: Schema.Array(ActionAttentionFact),
  pendingActions: Schema.Array(PendingActionObservation),
})

export type SessionObservation = typeof SessionObservation.Type

/** Configured instructions resolved for a title: title file, global fallback, absent, or refused. */
export const TitleInstructions = Schema.Union([
  Schema.Struct({ source: Schema.Literal("title"), text: Schema.String }),
  Schema.Struct({ source: Schema.Literal("global"), text: Schema.String }),
  Schema.Struct({ source: Schema.Literal("none"), text: Schema.Null }),
  Schema.Struct({ source: Schema.Literal("refused"), text: Schema.Null, reason: Schema.String }),
])

export type TitleInstructions = typeof TitleInstructions.Type

/** Full inspection view of one title on a session: metadata, configured instructions, permissions, and grants. */
export const SessionTitleView = Schema.Struct({
  title: Id,
  displayTitle: Schema.String,
  description: Schema.NullOr(Schema.String),
  preferredSettings: Schema.NullOr(PreferredSettings),
  builtin: Schema.Boolean,
  providerId: Schema.NullOr(Id),
  toolsets: Schema.Array(Id),
  instructions: TitleInstructions,
  rules: Schema.Array(ResolvedPermissionRule),
  grants: Schema.Array(ApprovalGrant),
  hasGrants: Schema.Boolean,
})

export type SessionTitleView = typeof SessionTitleView.Type

/** The bounded semantic collection a page request selects. */
export const SemanticPageObject = Schema.Literals(["turns", "entries"])

export type SemanticPageObject = typeof SemanticPageObject.Type

/** A bounded revision-bound page of one semantic collection. */
export const SemanticPage = Schema.Union([
  Schema.Struct({
    object: Schema.Literal("turns"),
    revision: Id,
    items: Schema.Array(Turn),
    nextCursor: Schema.NullOr(Id),
    latestCheckpointWindowSnapshotId: Schema.NullOr(Id),
  }),
  Schema.Struct({
    object: Schema.Literal("entries"),
    revision: Id,
    items: Schema.Array(SemanticPageEntry),
    nextCursor: Schema.NullOr(Id),
    latestCheckpointWindowSnapshotId: Schema.NullOr(Id),
  }),
])

export type SemanticPage = typeof SemanticPage.Type

/** One authenticated chunk of a retained producer capture. */
export const RetainedCapture = Schema.Struct({
  sessionId: Id,
  entryId: Id,
  contentId: Id,
  name: Schema.String,
  mediaType: Schema.String,
  byteLength: Count,
  captureLossBytes: Count,
  offset: Count,
  data: Schema.String,
})

export type RetainedCapture = typeof RetainedCapture.Type

/**
 * Every request a client sends, by method name, with its params and result.
 * A connection's first request is one of the `auth.*` methods.
 */
export const methods = {
  /**
   * Exchanges a sign-in code from a GitHub sign-in for tokens; `verifier`
   * is the client's verifier whose challenge started the sign-in.
   */
  "auth.exchange": method(
    Schema.Struct({ code: Schema.String, verifier: Schema.String, protocolVersion: ProtocolVersion }),
    Tokens,
  ),
  "auth.refresh": method(
    Schema.Struct({ refreshToken: Schema.String, protocolVersion: ProtocolVersion }),
    Tokens,
  ),
  /** Authenticates the connection with an access token or an API token. */
  "auth.authenticate": method(
    Schema.Struct({ token: Schema.String, protocolVersion: ProtocolVersion }),
    Schema.Struct({ principal: Sender }),
  ),
  /** The actions this server declares; clients advertise support by these names. */
  "actions.list": method(Empty, Schema.Struct({ actions: Schema.Array(ActionDeclaration) })),
  /** Replaces the action names this authenticated connection supports. */
  "client.setActions": method(Schema.Struct({ actions: Schema.Array(Id) }), Empty),
  /** Registers dynamic titles owned by `providerId` on this authenticated Harness Client connection. */
  "client.registerTitles": method(
    Schema.Struct({
      providerId: Id,
      titles: Schema.Array(ClientTitleRegistration),
    }),
    Schema.Struct({ registered: Schema.Array(Id) }),
  ),
  /** Registers direct-only tools owned by `providerId` under one namespace and permission name. */
  "client.registerTools": method(
    Schema.Struct({
      providerId: Id,
      namespace: Id,
      permission: Id,
      toolset: Schema.NullOr(Id),
      tools: Schema.Array(ClientToolDeclaration),
    }),
    Schema.Struct({ registered: Schema.Array(Id) }),
  ),
  /** Settles one dispatched `client.tool.invoke` call from the owning Harness Client connection. */
  "client.tool.respond": method(
    Schema.Struct({
      invocationId: Id,
      outcome: ClientToolOutcome,
      content: Schema.String,
    }),
    Empty,
  ),
  /** Enqueues a rate-limited, idempotent developer notification component into a session. */
  "session.notify": method(
    Schema.Struct({
      sessionId: Id,
      notificationId: Id,
      heading: Schema.NonEmptyString,
      body: Schema.String,
      source: Schema.optionalKey(Id),
    }),
    Schema.Struct({
      inputId: Id,
      notificationId: Id,
      deduplicated: Schema.Boolean,
    }),
  ),
  /** Stores one validated raster image for `sessionId` with optional opaque metadata and returns its unique `storedContentId`. */
  "content.store": method(
    Schema.Struct({
      sessionId: Id,
      mediaType: Id,
      dataBase64: Schema.NonEmptyString,
      name: Schema.NonEmptyString,
      metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    }),
    Schema.Struct({
      storedContentId: Id,
      contentId: Id,
      mediaType: Id,
      byteLength: Count,
    }),
  ),
  /** The configured models and the one sessions start with by default. */
  "models.list": method(Empty, Schema.Struct({ models: Schema.Array(Model), defaultModel: Id })),
  /** The configured titles and the default title new sessions start with, if any. */
  "titles.list": method(Empty, Schema.Struct({ titles: Schema.Array(Title), defaultTitle: Schema.NullOr(Id) })),
  "session.list": method(Empty, Schema.Struct({ sessions: Schema.Array(SessionSummary) })),
  "session.create": method(
    Schema.Struct({
      /** Optional initial selection. Omission applies the configured title defaults. */
      selection: Schema.optionalKey(SelectionPatch),
    }),
    Schema.Struct({ session: SessionSummary }),
  ),
  /** Sets or clears a session's title; non-empty titles lock automatic updates until cleared. */
  "session.setTitle": method(
    Schema.Struct({
      sessionId: Id,
      title: Schema.NullOr(Schema.String),
    }),
    Schema.Struct({ session: SessionSummary }),
  ),
  /**
   * Streams the session's persisted events after `afterSeq`, or all of
   * them, as `session.event` notifications, then its live events. When
   * `replay` is `"compact"`, persisted replay events are coalesced and
   * returned inline in `events`, followed only by live notifications. When
   * `replay` is `"tail"` and `afterSeq` is omitted, only the active or
   * latest abnormal turn's compacted events are returned inline.
   */
  "session.subscribe": method(
    Schema.Struct({
      sessionId: Id,
      afterSeq: Schema.optionalKey(Seq),
      replay: Schema.optionalKey(Schema.Literals(["events", "compact", "tail"])),
    }),
    Schema.Struct({
      session: SessionSummary,
      events: Schema.optionalKey(Schema.Array(SessionEvent)),
    }),
  ),
  "session.unsubscribe": method(Schema.Struct({ sessionId: Id }), Empty),
  /** Without a mode, input is admitted as a later UserTurn at the running turn's next complete step, or starts one when idle. */
  "session.input": method(
    Schema.Struct({
      sessionId: Id,
      /** The caller's stable identity for this submission; retries reuse it and its payload. */
      submissionId: Schema.optionalKey(Id),
      text: Schema.String,
      attachments: Schema.optionalKey(Schema.Array(RetainedAttachmentRef)),
      /** Requested selection changes applied with this input at admission. */
      selection: Schema.optionalKey(SelectionPatch),
      mode: Schema.optionalKey(InputMode),
    }),
    Schema.Struct({ inputId: Id, submissionId: Id, receipt: InputReceipt }),
  ),
  /** Resolves the receipt of one caller-owned submission, or reports it not observed. */
  "session.input.receipt": method(
    Schema.Struct({ sessionId: Id, submissionId: Id }),
    InputReceiptLookup,
  ),
  /** Updates a still-waiting user input in place, preserving its mode and queue position. */
  "session.input.update": method(
    Schema.Struct({
      sessionId: Id,
      inputId: Id,
      text: Schema.String,
      attachments: Schema.optionalKey(Schema.Array(RetainedAttachmentRef)),
      selection: Schema.optionalKey(SelectionPatch),
    }),
    Schema.Struct({ inputId: Id }),
  ),
  /** Deletes a still-waiting user input before admission. */
  "session.input.delete": method(
    Schema.Struct({ sessionId: Id, inputId: Id }),
    Schema.Struct({ deleted: Schema.Literal(true) }),
  ),
  /** Starts a frozen waiting human input immediately, or promotes a queued input to steer while running. */
  "session.input.sendNow": method(
    Schema.Struct({ sessionId: Id, inputId: Id }),
    Schema.Struct({
      inputId: Id,
      disposition: Schema.Literals(["started", "promoted"]),
    }),
  ),
  /** Reorders still-waiting human inputs into the specified admission order. */
  "session.input.reorder": method(
    Schema.Struct({ sessionId: Id, inputIds: Schema.Array(Id) }),
    Schema.Struct({ inputIds: Schema.Array(Id) }),
  ),
  /** A coherent owner snapshot of ordered pending input and coordinated eligibility. */
  "session.observe": method(Schema.Struct({ sessionId: Id }), SessionObservation),
  /** Completes a pending client action with its declared result. */
  "action.complete": method(Schema.Struct({ sessionId: Id, actionId: Id, result: Schema.Unknown }), Empty),
  /** Updates a live action's human-interaction attention hint without completing it. */
  "action.reportInteraction": method(
    Schema.Struct({ actionId: Id, needsHumanInput: Schema.Boolean }),
    Empty,
  ),
  /** Retries an idle session whose last turn ended abnormally, applying an optional selection patch without injecting continuation content. */
  "session.retry": method(
    Schema.Struct({
      sessionId: Id,
      selection: Schema.optionalKey(SelectionPatch),
    }),
    Empty,
  ),
  "session.cancel": method(
    Schema.Struct({ sessionId: Id, expectedTurnId: Id }),
    Schema.Struct({
      outcome: Schema.Literals(["cancelled", "no_longer_current"]),
      currentTurnId: Schema.NullOr(Id),
    }),
  ),
  /** Canonical semantic content and successful checkpoint window snapshots for owner analysis. */
  "session.semantics": method(Schema.Struct({ sessionId: Id }), SemanticHistory),
  /** One bounded page of turns or typed entries. */
  "session.semantics.page": method(
    Schema.Struct({
      sessionId: Id,
      object: SemanticPageObject,
      revision: Schema.optionalKey(Id),
      cursor: Schema.optionalKey(Id),
      direction: Schema.optionalKey(Schema.Literals(["forward", "backward"])),
      limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
    }),
    SemanticPage,
  ),
  /** Reads one typed entry body a page omitted. */
  "session.semantics.body": method(
    Schema.Struct({ sessionId: Id, entryId: Id, contentId: Id }),
    Schema.Struct({ entry: SemanticEntry }),
  ),
  /** Lists all checkpoint windows of a session with snapshot counts and latest snapshot ids. */
  "session.checkpointWindows.list": method(
    Schema.Struct({ sessionId: Id }),
    Schema.Struct({
      checkpointWindows: Schema.Array(CheckpointWindowSummary),
      latestSnapshotId: Schema.NullOr(Id),
    }),
  ),
  /** Lists bounded checkpoint window snapshot summaries, optionally scoped to one checkpoint window. */
  "session.checkpointWindows.snapshots": method(
    Schema.Struct({
      sessionId: Id,
      checkpointWindowPosition: Schema.optionalKey(Seq),
      cursor: Schema.optionalKey(Id),
      direction: Schema.optionalKey(Schema.Literals(["forward", "backward"])),
      limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
    }),
    Schema.Struct({
      items: Schema.Array(CheckpointWindowSnapshotSummary),
      nextCursor: Schema.NullOr(Id),
      latestSnapshotId: Schema.NullOr(Id),
    }),
  ),
  /** Reads one successful checkpoint window snapshot by snapshot identity or generating model call identity. */
  "session.checkpointWindows.snapshot": method(
    Schema.Union([
      Schema.Struct({ sessionId: Id, snapshotId: Id }),
      Schema.Struct({ sessionId: Id, modelCallId: Id }),
    ]),
    Schema.Struct({ snapshot: CheckpointWindowSnapshot }),
  ),
  /** Reads the exact secondary timelines and untrimmed primary timeline visible to the agent. */
  "session.timelines.get": method(
    Schema.Struct({ sessionId: Id }),
    SessionTimelines,
  ),
  /** Stored provider usage for one bounded set of model calls. */
  "session.modelCalls.usage": method(
    Schema.Struct({
      sessionId: Id,
      modelCallIds: Schema.Array(Id).check(Schema.isMaxLength(100)),
    }),
    Schema.Struct({ usage: Schema.Array(ModelCallUsage) }),
  ),
  /** Configured instructions, effective permission rules, and grants for one title on a session. */
  "session.title.get": method(
    Schema.Struct({ sessionId: Id, title: Schema.optionalKey(Id) }),
    SessionTitleView,
  ),
  /** Owner-client access to persisted always approvals, independent of agent tools. */
  "session.grants.list": method(
    Schema.Struct({ sessionId: Id }),
    Schema.Struct({ grants: Schema.Array(ApprovalGrant) }),
  ),
  /** Revokes one persisted always approval for a title by its stored position. */
  "session.grants.revoke": method(
    Schema.Struct({ sessionId: Id, title: Id, position: Seq }),
    Schema.Struct({ revoked: Schema.Boolean }),
  ),
  /** Clears this branch's persisted always approvals for one title. */
  "session.grants.clear": method(
    Schema.Struct({ sessionId: Id, title: Id }),
    Schema.Struct({ cleared: Count }),
  ),
  /** Copies the session through the user turn `runId`, or entirely, into a new session. */
  "session.fork": method(
    Schema.Struct({
      sessionId: Id,
      runId: Schema.optionalKey(Id),
      historyScope: Id,
      operationId: Id,
    }),
    Schema.Struct({ session: SessionSummary }),
  ),
  /**
   * Removes the turn `runId`, whose starting input holds a user message, and
   * every later turn, then reruns its user messages, or `text` instead.
   */
  "session.rewind": method(
    Schema.Struct({
      sessionId: Id,
      runId: Id,
      historyScope: Id,
      operationId: Id,
      text: Schema.optionalKey(Schema.String),
      /** New selection changes submitted with the reconstructed input. */
      selection: Schema.optionalKey(SelectionPatch),
    }),
    Empty,
  ),
  /** Inspects one history boundary and issues its pending-aware confirmation scope. */
  "session.history.inspect": method(
    Schema.Struct({ sessionId: Id, runId: Schema.optionalKey(Id) }),
    Schema.Struct({ scope: MutationScope, target: Schema.NullOr(HistoryTarget) }),
  ),
  /** Resolves one accepted rewind or fork operation, or reports it unresolved or not observed. */
  "session.history.result": method(
    Schema.Struct({ sessionId: Id, operationId: Id }),
    HistoryOperationResult,
  ),
  /** Authenticated owner-client metadata for retained content and its representations. */
  "content.get": method(
    Schema.Struct({ sessionId: Id, contentId: Id, referenceId: Id }),
    Schema.Struct({ content: RetainedContent }),
  ),
  /** Reads a bounded chunk of one entry-owned retained producer capture. */
  "content.capture": method(
    Schema.Struct({
      sessionId: Id,
      entryId: Id,
      contentId: Id,
      offset: Count,
      length: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_536 })),
    }),
    Schema.Struct({ capture: RetainedCapture }),
  ),
  /** Creates a draft-owned staging upload that survives disconnects. */
  "upload.create": method(
    Schema.Struct({ draftId: Id, name: Schema.String, mediaType: Schema.String, size: Count }),
    Schema.Struct({ upload: UploadStatus }),
  ),
  "upload.status": method(
    Schema.Struct({ uploadId: Id }),
    Schema.Struct({ upload: UploadStatus }),
  ),
  /** Appends a chunk at a repeat-safe offset. `data` is standard base64. */
  "upload.append": method(
    Schema.Struct({ uploadId: Id, offset: Count, data: Schema.String }),
    Schema.Struct({ upload: UploadStatus }),
  ),
  "upload.finalize": method(
    Schema.Struct({ uploadId: Id, size: Count, digest: Schema.String }),
    Schema.Struct({ upload: UploadStatus }),
  ),
  /** Stages a supported non-text host or session-workspace file directly into draft uploads. */
  "upload.stagePath": method(
    Schema.Struct({
      draftId: Id,
      sessionId: Schema.optionalKey(Schema.NullOr(Id)),
      path: Schema.String,
    }),
    StagePathResult,
  ),
  /** Lists and fuzzy-matches host or session-workspace files and directories for `@` completion. */
  "fs.complete": method(
    Schema.Struct({
      sessionId: Schema.optionalKey(Schema.NullOr(Id)),
      query: Schema.String,
      limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
    }),
    PathCompletionResult,
  ),
  /** Lists owner-scoped interactive artifacts linked to a session or across the owner catalog. */
  "artifact.list": method(
    Schema.Struct({
      sessionId: Schema.optionalKey(Id),
      scope: Schema.optionalKey(Schema.Literals(["session", "all"])),
    }),
    Schema.Struct({ artifacts: Schema.Array(ArtifactSummary) }),
  ),
  /** Reads one owner-scoped artifact's metadata, durable state, and optional latest source code. */
  "artifact.get": method(
    Schema.Struct({
      artifactId: Id,
      includeSource: Schema.optionalKey(Schema.Boolean),
    }),
    Schema.Struct({ artifact: ArtifactDetail }),
  ),
  /** Updates an artifact's durable JSON state with optional optimistic stateVersion check. */
  "artifact.state.set": method(
    Schema.Struct({
      artifactId: Id,
      mode: Schema.Literals(["replace", "patch"]),
      state: Schema.Unknown,
      expectedStateVersion: Schema.optionalKey(Count),
    }),
    Schema.Struct({
      artifactId: Id,
      state: Schema.Unknown,
      stateVersion: Count,
      updatedAt: Timestamp,
    }),
  ),
  /** Submits a rate-limited wake-up event from a linked artifact into a session's input queue. */
  "artifact.event.emit": method(
    Schema.Struct({
      sessionId: Id,
      artifactId: Id,
      submissionId: Id,
      eventType: Id,
      summary: Schema.String,
      payload: Schema.Unknown,
      delivery: Schema.optionalKey(InputMode),
    }),
    Schema.Struct({ receipt: InputReceipt }),
  ),
  /** Links an existing owner-scoped artifact to a session. */
  "artifact.link": method(
    Schema.Struct({ sessionId: Id, artifactId: Id }),
    Schema.Struct({ artifact: ArtifactSummary }),
  ),
  /** Unlinks an owner-scoped artifact from a session without deleting it. */
  "artifact.unlink": method(
    Schema.Struct({ sessionId: Id, artifactId: Id }),
    Schema.Struct({ artifactId: Id, unlinked: Schema.Boolean }),
  ),
  /** Deletes an owner-scoped artifact, cascading links/revisions and clearing active window targets. */
  "artifact.delete": method(
    Schema.Struct({ artifactId: Id }),
    Schema.Struct({ artifactId: Id, deleted: Schema.Boolean }),
  ),
  /** Reads the persisted synced Secondary Window state for one session. */
  "session.window.get": method(
    Schema.Struct({ sessionId: Id }),
    Schema.Struct({ window: SessionWindowState }),
  ),
  /** Updates and broadcasts one session's synced Secondary Window visibility and active target. */
  "session.window.set": method(
    Schema.Struct({
      sessionId: Id,
      isOpen: Schema.Boolean,
      activeTarget: Schema.NullOr(SessionWindowTarget),
    }),
    Schema.Struct({ window: SessionWindowState }),
  ),
} as const

export type Methods = typeof methods
export type MethodName = keyof Methods
export type ParamsOf<M extends MethodName> = Methods[M]["params"]["Type"]
export type ResultOf<M extends MethodName> = Methods[M]["result"]["Type"]

export const methodNames = Object.keys(methods) as ReadonlyArray<MethodName>

/** The methods a connection may send before it is authenticated. */
export const authMethods = ["auth.exchange", "auth.refresh", "auth.authenticate"] as const satisfies ReadonlyArray<MethodName>
