import { Schema } from "effect"
import {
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
import { RetainedAttachmentRef } from "./owner.ts"
import { ArtifactSummary, SessionWindowTarget } from "./artifacts.ts"

/*
 * Session events. Events for text, reasoning, tool calls, and run lifecycle
 * carry the AG-UI 1.0 event type and fields for the same purpose; a run is
 * a turn, and AG-UI's threadId is the session id. The other events are this
 * protocol's own.
 */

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

export const RunStarted = event("RUN_STARTED", {
  threadId: Id,
  /** The stable identifier of this UserTurn and its following AgentTurn. */
  runId: Id,
  /** The full effective selection established at this UserTurn boundary. */
  selection: SessionSelection,
  /** The immutable applied selection revision used for attribution. */
  selectionRevision: Id,
  cause: TurnCause,
  /** The user messages the run's starting input holds, none or several, in order. */
  userMessageIds: Schema.Array(Id),
  /** The full ordered membership of the admitted UserTurn. */
  membership: Schema.Array(TurnInput),
})

export const RunFinished = event("RUN_FINISHED", {
  threadId: Id,
  runId: Id,
  outcome: Schema.Union([
    Schema.Struct({ type: Schema.Literal("success") }),
    Schema.Struct({ type: Schema.Literal("cancelled") }),
  ]),
})

export const RunError = event("RUN_ERROR", {
  runId: Id,
  message: Schema.String,
  code: Schema.optionalKey(Schema.String),
})

/** A run that was still running when the server stopped, ended at the next start. */
export const RunInterrupted = event("RUN_INTERRUPTED", {
  threadId: Id,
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

export const TextMessageStart = event("TEXT_MESSAGE_START", {
  modelCallId: Id,
  messageId: Id,
  role: Schema.Literal("assistant"),
})

export const TextMessageContent = event("TEXT_MESSAGE_CONTENT", {
  modelCallId: Id,
  messageId: Id,
  delta: Schema.String,
})

export const TextMessageEnd = event("TEXT_MESSAGE_END", { modelCallId: Id, messageId: Id })

export const ReasoningStart = event("REASONING_START", { modelCallId: Id, messageId: Id })

export const ReasoningMessageStart = event("REASONING_MESSAGE_START", {
  modelCallId: Id,
  messageId: Id,
  role: Schema.Literal("reasoning"),
})

export const ReasoningMessageContent = event("REASONING_MESSAGE_CONTENT", {
  modelCallId: Id,
  messageId: Id,
  delta: Schema.String,
})

export const ReasoningMessageEnd = event("REASONING_MESSAGE_END", { modelCallId: Id, messageId: Id })

export const ReasoningEnd = event("REASONING_END", { modelCallId: Id, messageId: Id })

export const ToolCallStart = event("TOOL_CALL_START", {
  modelCallId: Id,
  toolCallId: Id,
  toolCallName: Schema.String,
  parentMessageId: Schema.optionalKey(Id),
  invocationId: Schema.optionalKey(Id),
})

export const ToolCallArgs = event("TOOL_CALL_ARGS", {
  modelCallId: Id,
  toolCallId: Id,
  delta: Schema.String,
})

export const ToolCallEnd = event("TOOL_CALL_END", { modelCallId: Id, toolCallId: Id, invocationId: Schema.optionalKey(Id) })

/** The server started running a tool call; a call with no such event never ran. */
export const ToolExecutionStarted = event("TOOL_EXECUTION_STARTED", {
  modelCallId: Id,
  toolCallId: Id,
  invocationId: Schema.optionalKey(Id),
})

export const ToolCallResult = event("TOOL_CALL_RESULT", {
  modelCallId: Id,
  messageId: Id,
  toolCallId: Id,
  role: Schema.Literal("tool"),
  content: Schema.String,
  outcome: ToolOutcome,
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

/** A user message stored to wait for a turn; its `INPUT_RECEIVED` follows when a turn takes it. */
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

/** A user message entering an admitted UserTurn. Inputs of each mode enter in arrival order. */
export const InputReceived = event("INPUT_RECEIVED", {
  inputId: Id,
  /** The caller-owned submission that produced this input, when the sender named one. */
  submissionId: Schema.optionalKey(Id),
  text: Schema.String,
  mode: InputMode,
  sender: MessageSender,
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

/**
 * One developer component as the model receives it: how it was injected,
 * its heading, and its text, the heading line included.
 */
export const DeveloperComponent = Schema.Struct({
  type: Schema.Literals(["seed", "state", "notification"]),
  heading: Schema.String,
  text: Schema.String,
})

/** A developer message entering the conversation: adjoining components the run's model receives together. */
export const DeveloperMessage = event("DEVELOPER_MESSAGE", {
  runId: Id,
  components: Schema.Array(DeveloperComponent),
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

/** A compaction call replaced the text of the compaction entry `number`, keeping its number and place. */
export const TimelineEntryReplaced = event("TIMELINE_ENTRY_REPLACED", {
  runId: Id,
  number: Seq,
  text: Schema.String,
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

/** A ContextManagement workflow's check `attempt` of `research/` and `memory-draft/` found violations. */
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

/** A live action was assigned to one connection; execution authority itself is not replayable. */
export const ActionAssigned = event("ACTION_ASSIGNED", { actionId: Id, name: Id })

export const ActionOutcome = Schema.Literals(["completed", "canceled", "timedOut", "disconnected", "failed"])

/** A live action reached its one terminal outcome, observed by every session subscriber. */
export const ActionSettled = event("ACTION_SETTLED", { actionId: Id, name: Id, outcome: ActionOutcome })

/** The assigned executor reported or withdrew a human-interaction need for its live action. */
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

/** An owner-scoped interactive artifact was linked to this session. */
export const ArtifactLinked = event("ARTIFACT_LINKED", {
  artifact: ArtifactSummary,
})

/** An owner-scoped interactive artifact was unlinked from this session or deleted. */
export const ArtifactUnlinked = event("ARTIFACT_UNLINKED", {
  artifactId: Id,
  reason: Schema.Literals(["unlinked", "deleted"]),
})

/** An artifact's metadata, revision, commands, or network allowlist changed. */
export const ArtifactUpdated = event("ARTIFACT_UPDATED", {
  artifact: ArtifactSummary,
  revisionChanged: Schema.Boolean,
  networkAllowlistChanged: Schema.Boolean,
})

/** An artifact's durable JSON state changed. */
export const ArtifactStateUpdated = event("ARTIFACT_STATE_UPDATED", {
  artifactId: Id,
  state: Schema.Unknown,
  stateVersion: Count,
  updatedAt: Timestamp,
})

/** A session's synced Secondary Window visibility or active target changed. */
export const SessionWindowUpdated = event("SESSION_WINDOW_UPDATED", {
  isOpen: Schema.Boolean,
  activeTarget: Schema.NullOr(SessionWindowTarget),
  revision: Count,
  updatedAt: Timestamp,
})

export const SessionEventBody = Schema.Union([
  RunStarted,
  RunFinished,
  RunError,
  RunInterrupted,
  ModelCallStarted,
  ModelCallCommitted,
  ModelCallDiscarded,
  TextMessageStart,
  TextMessageContent,
  TextMessageEnd,
  ReasoningStart,
  ReasoningMessageStart,
  ReasoningMessageContent,
  ReasoningMessageEnd,
  ReasoningEnd,
  ToolCallStart,
  ToolCallArgs,
  ToolCallEnd,
  ToolExecutionStarted,
  ToolCallResult,
  ProgramCallFinished,
  SessionCreated,
  InputWaiting,
  InputWaitingUpdated,
  InputWaitingRemoved,
  InputWaitingReordered,
  InputReceived,
  SelectionChanged,
  SessionRewound,
  DeveloperMessage,
  CheckpointWindowSeeded,
  SessionError,
  TimelineEntryRecorded,
  TimelineEntryReplaced,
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
  ArtifactLinked,
  ArtifactUnlinked,
  ArtifactUpdated,
  ArtifactStateUpdated,
  SessionWindowUpdated,
])

export type SessionEventBody = typeof SessionEventBody.Type

/** One persisted event of a session, numbered by the session's sequence counter. */
export const SessionEvent = Schema.Struct({
  sessionId: Id,
  seq: Seq,
  timestamp: Timestamp,
  event: SessionEventBody,
})

export type SessionEvent = typeof SessionEvent.Type
