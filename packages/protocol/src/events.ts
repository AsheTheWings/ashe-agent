import { Schema } from "effect"
import { ProvisionalSessionItem, SessionItem } from "./items.ts"
import { RetainedAttachmentRef } from "./owner.ts"
import {
  BrowserSessionInfo,
  Count,
  EntryKind,
  Id,
  InputMode,
  MessageSender,
  PermissionAnswer,
  Sender,
  Seq,
  SessionSelection,
  SessionTitleSource,
  Timestamp,
  ToolOutcome,
  WorkflowKind,
} from "./shared.ts"

const event = <const T extends string, F extends Schema.Struct.Fields>(type: T, fields: F) =>
  Schema.Struct({ type: Schema.Literal(type), ...fields })

/** What started a turn: a user message, a post-context continuation, a notification, or a retry of an abnormal stop. */
export const TurnCause = Schema.Literals(["user", "continuation", "notification", "retry"])

/**
 * One content identity admitted in a UserTurn, in render order. The system
 * entry names the checkpoint window that supplies the harness content.
 */
export const TurnInput = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("system"), inputId: Id }),
  Schema.Struct({ kind: Schema.Literal("developer"), inputId: Id }),
  Schema.Struct({ kind: Schema.Literal("user"), inputId: Id }),
])

export type TurnInput = typeof TurnInput.Type

export const TurnStarted = event("TURN_STARTED", {
  sessionId: Id,
  /** The stable identifier of this UserTurn and its following AgentTurn. */
  runId: Id,
  /** The full effective selection established at this UserTurn boundary. */
  selection: SessionSelection,
  /** The immutable applied selection revision used for attribution. */
  selectionRevision: Id,
  cause: TurnCause,
  /** The user messages the turn's starting input holds, none or several, in order. */
  userMessageIds: Schema.Array(Id),
  /** The full ordered membership of the admitted UserTurn. */
  membership: Schema.Array(TurnInput),
})

export const TurnFinished = event("TURN_FINISHED", {
  sessionId: Id,
  runId: Id,
  outcome: Schema.Union([
    Schema.Struct({ type: Schema.Literal("success") }),
    Schema.Struct({ type: Schema.Literal("cancelled") }),
  ]),
})

export const TurnError = event("TURN_ERROR", {
  runId: Id,
  message: Schema.String,
  code: Schema.optionalKey(Schema.String),
})

/** A turn that was still running when the server stopped, ended at the next start. */
export const TurnInterrupted = event("TURN_INTERRUPTED", {
  sessionId: Id,
  runId: Id,
})

/** A model call whose generated chunks remain provisional until commitment. */
export const ModelCallStarted = event("MODEL_CALL_STARTED", {
  runId: Id,
  modelCallId: Id,
  ordinal: Seq,
})

/** Successful whole-response commitment makes the completed checkpoint window snapshot durable. */
export const ModelCallCommitted = event("MODEL_CALL_COMMITTED", {
  runId: Id,
  modelCallId: Id,
  snapshotId: Id,
})

/** A failed, cancelled, or interrupted attempt whose provisional output clients must discard. */
export const ModelCallDiscarded = event("MODEL_CALL_DISCARDED", {
  runId: Id,
  modelCallId: Id,
  reason: Schema.Literals(["failed", "cancelled", "interrupted"]),
})

/** A provisional item began streaming prior to commitment. */
export const ItemStarted = event("ITEM_STARTED", {
  item: ProvisionalSessionItem,
})

export const ItemDeltaField = Schema.Literals(["text", "reasoning", "tool_args"])

export type ItemDeltaField = typeof ItemDeltaField.Type

/** An incremental text, reasoning, or tool-argument delta for an in-flight item. */
export const ItemDelta = event("ITEM_DELTA", {
  itemId: Id,
  modelCallId: Schema.NullOr(Id),
  field: ItemDeltaField,
  delta: Schema.String,
})

/** A canonical item committed to session history (identical shape to `session.items.*`). */
export const ItemCompleted = event("ITEM_COMPLETED", {
  item: SessionItem,
})

/** The server started running a tool call; a call with no such event never ran. */
export const ToolExecutionStarted = event("TOOL_EXECUTION_STARTED", {
  modelCallId: Id,
  toolCallId: Id,
  invocationId: Schema.optionalKey(Id),
})

/**
 * A tool call that the code mode program of the `execute` call `toolCallId`
 * made ended, with the permission name of the tool it called.
 */
export const ProgramCallFinished = event("PROGRAM_CALL_FINISHED", {
  modelCallId: Id,
  toolCallId: Id,
  tool: Schema.String,
  outcome: ToolOutcome,
})

/** The first event of every session. */
export const SessionCreated = event("SESSION_CREATED", {
  /** The session's own directory, its starting working directory. */
  sessionDir: Schema.String,
  selection: SessionSelection,
  forkedFrom: Schema.NullOr(
    Schema.Struct({
      sessionId: Id,
      /** The last run copied, or null when the fork copied every run. */
      runId: Schema.NullOr(Id),
    }),
  ),
})

/** A user message stored to wait for a turn; its `ITEM_COMPLETED` (`user`) follows when a turn admits it. */
export const InputWaiting = event("INPUT_WAITING", {
  inputId: Id,
  /** The caller-owned submission that produced this input, when the sender named one. */
  submissionId: Schema.optionalKey(Id),
  text: Schema.String,
  mode: InputMode,
  sender: MessageSender,
  attachments: Schema.optionalKey(Schema.Array(RetainedAttachmentRef)),
})

/** A waiting user input was updated in place (either coalesced steer or edited). */
export const InputWaitingUpdated = event("INPUT_WAITING_UPDATED", {
  inputId: Id,
  submissionId: Schema.optionalKey(Id),
  text: Schema.String,
  mode: InputMode,
  attachments: Schema.optionalKey(Schema.Array(RetainedAttachmentRef)),
})

/** A waiting user input was explicitly removed before admission. */
export const InputWaitingRemoved = event("INPUT_WAITING_REMOVED", {
  inputId: Id,
})

/** Still-waiting human inputs were reordered into a new admission order. */
export const InputWaitingReordered = event("INPUT_WAITING_REORDERED", {
  inputIds: Schema.Array(Id),
})

/** The session's applied title, model, and checkpoint window selection changed. */
export const SelectionChanged = event("SELECTION_CHANGED", {
  selection: SessionSelection,
  selectionRevision: Id,
  sender: Sender,
})

/**
 * A rewind removed every event from `firstRemovedSeq` on; a client drops
 * them before applying the events after this one.
 */
export const SessionRewound = event("SESSION_REWOUND", {
  runId: Id,
  firstRemovedSeq: Seq,
  /** Pending deliveries cleared before the reconstructed input was stored. */
  clearedInputIds: Schema.Array(Id),
})

/** One developer component as the model receives it: how it was injected, its heading, and its text. */
export const DeveloperComponent = Schema.Struct({
  type: Schema.Literals(["seed", "state", "notification"]),
  heading: Schema.String,
  text: Schema.String,
})

/**
 * The seed a checkpoint window construction rendered after its harness
 * instructions; `runId` is null for the session's first checkpoint window.
 */
export const CheckpointWindowSeeded = event("CHECKPOINT_WINDOW_SEEDED", {
  runId: Schema.NullOr(Id),
  checkpointWindow: Count,
  components: Schema.Array(DeveloperComponent),
})

/**
 * A failure that leaves the session usable, such as an unreadable user
 * instructions file; `runId` names the run it happened in, if any.
 */
export const SessionError = event("SESSION_ERROR", {
  code: Schema.String,
  message: Schema.String,
  runId: Schema.optionalKey(Id),
})

/** A timeline entry as recorded: its number in the session's one sequence, its kind, its fields, and what a done entry resolves. */
export const TimelineEntry = Schema.Struct({
  number: Seq,
  kind: EntryKind,
  /** Field values by name, such as `Text`; a compaction or handoff entry's text is its `Text`. */
  fields: Schema.Record(Schema.String, Schema.String),
  /** The open and problem entries a done entry resolves. */
  resolves: Schema.Array(Seq),
})

/** An entry recorded in the session's timelines, owned by the run `runId`. */
export const TimelineEntryRecorded = event("TIMELINE_ENTRY", {
  runId: Id,
  entry: TimelineEntry,
})

/** A multi-turn workflow started on the session, triggered by the reserve running short or by the checkpoint window limit. */
export const WorkflowStarted = event("WORKFLOW_STARTED", {
  runId: Id,
  workflow: WorkflowKind,
  trigger: Schema.Literals(["threshold", "limit"]),
})

/** A ContextManagement workflow's clearing `attempt`, 1 to 3, replaced tool results with placeholders, freeing an estimate of tokens. */
export const ToolResultsCleared = event("TOOL_RESULTS_CLEARED", {
  runId: Id,
  attempt: Seq,
  tokensFreed: Count,
})

/** A checkpoint window construction after ContextManagement failed; the session keeps its current checkpoint window. */
export const CheckpointWindowFailed = event("CHECKPOINT_WINDOW_FAILED", {
  runId: Id,
  message: Schema.String,
})

/** A ContextManagement workflow's check `attempt` of `research/` and `timelines-draft/` found violations. */
export const ValidationFailed = event("VALIDATION_FAILED", {
  runId: Id,
  attempt: Seq,
  violations: Schema.Array(Schema.String),
})

/** One option of a question: its label and what choosing it means. */
export const QuestionOption = Schema.Struct({
  label: Schema.String,
  description: Schema.String,
})

export const Question = Schema.Struct({
  id: Schema.String,
  header: Schema.String,
  question: Schema.String,
  options: Schema.Array(QuestionOption),
})

/**
 * The agent asks the user `questions` in the tool call `toolCallId`;
 * `feedback` answers the session's previous question set and comes first.
 */
export const QuestionsAsked = event("QUESTIONS_ASKED", {
  runId: Id,
  toolCallId: Id,
  questionSetId: Id,
  feedback: Schema.optionalKey(Schema.String),
  questions: Schema.Array(Question),
})

/** The answer to one question: an option's label as the selection, a note, both, or neither for a skipped question. */
export const QuestionAnswer = Schema.Struct({
  id: Schema.String,
  selection: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.String),
})

/** The first answer to a question set, which closes it in every client. */
export const QuestionsAnswered = event("QUESTIONS_ANSWERED", {
  questionSetId: Id,
  answers: Schema.Array(QuestionAnswer),
  sender: Sender,
})

export const PermissionRequested = event("PERMISSION_REQUESTED", {
  requestId: Id,
  runId: Id,
  toolCallId: Id,
  permission: Schema.String,
  /** The subjects the rules asked about, such as paths, commands, or URLs. */
  subjects: Schema.Array(Schema.String),
  /** The patterns an `always` answer grants. */
  patterns: Schema.Array(Schema.String),
})

export const PermissionResolved = event("PERMISSION_RESOLVED", {
  requestId: Id,
  answer: PermissionAnswer,
  message: Schema.optionalKey(Schema.String),
  /** The client that answered; absent when another answer or a new grant resolved it. */
  sender: Schema.optionalKey(Sender),
})

export const PermissionWithdrawn = event("PERMISSION_WITHDRAWN", {
  requestId: Id,
  reason: Schema.Literals(["canceled", "restart"]),
})

/** A live action opened on the session (either session-owned or assigned to a capable connection). */
export const ActionAssigned = event("ACTION_ASSIGNED", { actionId: Id, name: Id })

export const ActionOutcome = Schema.Literals(["completed", "canceled", "timedOut", "disconnected", "failed"])

/** A live action reached its one terminal outcome, observed by every session subscriber. */
export const ActionSettled = event("ACTION_SETTLED", { actionId: Id, name: Id, outcome: ActionOutcome })

/** A live action signaled or cleared its human-interaction attention state. */
export const ActionAttention = event("ACTION_ATTENTION", {
  actionId: Id,
  name: Id,
  runId: Schema.NullOr(Id),
  needsHumanInput: Schema.Boolean,
})

/** Pending input, history or execution eligibility changed; reread owner observation. */
export const ObservationChanged = event("OBSERVATION_CHANGED", { revision: Id })

/** A session's display title or ownership changed. */
export const SessionTitleUpdated = event("SESSION_TITLE_UPDATED", {
  title: Schema.NullOr(Schema.String),
  source: SessionTitleSource,
})

/** A session's bound browserctl session opened, updated, or closed. */
export const BrowserSessionChanged = event("BROWSER_SESSION_CHANGED", {
  browserSession: Schema.NullOr(BrowserSessionInfo),
})
/** Session-scoped permission overrides or grants changed. */
export const SessionPermissionsChanged = event("SESSION_PERMISSIONS_CHANGED", {})

export const SessionEventBody = Schema.Union([
  TurnStarted,
  TurnFinished,
  TurnError,
  TurnInterrupted,
  ModelCallStarted,
  ModelCallCommitted,
  ModelCallDiscarded,
  ItemStarted,
  ItemDelta,
  ItemCompleted,
  ToolExecutionStarted,
  ProgramCallFinished,
  SessionCreated,
  InputWaiting,
  InputWaitingUpdated,
  InputWaitingRemoved,
  InputWaitingReordered,
  SelectionChanged,
  SessionRewound,
  CheckpointWindowSeeded,
  SessionError,
  TimelineEntryRecorded,
  WorkflowStarted,
  ToolResultsCleared,
  CheckpointWindowFailed,
  ValidationFailed,
  QuestionsAsked,
  QuestionsAnswered,
  PermissionRequested,
  PermissionResolved,
  PermissionWithdrawn,
  ActionAssigned,
  ActionSettled,
  ActionAttention,
  ObservationChanged,
  SessionTitleUpdated,
  BrowserSessionChanged,
  SessionPermissionsChanged,
])

export type SessionEventBody = typeof SessionEventBody.Type

/** Closed set of recognized Protocol v3 `SessionEventBody` type tags. */
export const SESSION_EVENT_TYPES: ReadonlySet<string> = new Set([
  "TURN_STARTED",
  "TURN_FINISHED",
  "TURN_ERROR",
  "TURN_INTERRUPTED",
  "MODEL_CALL_STARTED",
  "MODEL_CALL_COMMITTED",
  "MODEL_CALL_DISCARDED",
  "ITEM_STARTED",
  "ITEM_DELTA",
  "ITEM_COMPLETED",
  "TOOL_EXECUTION_STARTED",
  "PROGRAM_CALL_FINISHED",
  "SESSION_CREATED",
  "INPUT_WAITING",
  "INPUT_WAITING_UPDATED",
  "INPUT_WAITING_REMOVED",
  "INPUT_WAITING_REORDERED",
  "SELECTION_CHANGED",
  "SESSION_REWOUND",
  "CHECKPOINT_WINDOW_SEEDED",
  "SESSION_ERROR",
  "TIMELINE_ENTRY",
  "WORKFLOW_STARTED",
  "TOOL_RESULTS_CLEARED",
  "CHECKPOINT_WINDOW_FAILED",
  "VALIDATION_FAILED",
  "QUESTIONS_ASKED",
  "QUESTIONS_ANSWERED",
  "PERMISSION_REQUESTED",
  "PERMISSION_RESOLVED",
  "PERMISSION_WITHDRAWN",
  "ACTION_ASSIGNED",
  "ACTION_SETTLED",
  "ACTION_ATTENTION",
  "OBSERVATION_CHANGED",
  "SESSION_TITLE_UPDATED",
  "BROWSER_SESSION_CHANGED",
  "SESSION_PERMISSIONS_CHANGED",
])

/** One persisted event of a session, numbered by the session's sequence counter. */
export const SessionEvent = Schema.Struct({
  sessionId: Id,
  seq: Seq,
  timestamp: Timestamp,
  event: SessionEventBody,
})

export type SessionEvent = typeof SessionEvent.Type
