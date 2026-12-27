import { Schema } from "effect"

/** The protocol versions this package describes, newest last. */
export const PROTOCOL_VERSIONS = [3] as const

export const PROTOCOL_VERSION = PROTOCOL_VERSIONS[PROTOCOL_VERSIONS.length - 1]!

/** Protocol versions are positive integers; which ones a server supports is its own choice. */
export const ProtocolVersion = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

export const Id = Schema.NonEmptyString

/** Milliseconds since the Unix epoch. */
export const Timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

/** Feature flags advertised by a harness during authentication and remote handshakes. */
export const HarnessCapabilities = Schema.Struct({
  clientPrimitives: Schema.Boolean,
  agentDbs: Schema.Boolean,
  sharedMemory: Schema.Boolean,
  stagePath: Schema.Boolean,
  fsComplete: Schema.Boolean,
})

export type HarnessCapabilities = typeof HarnessCapabilities.Type

/** A sampling temperature from 0 to 2. */
export const Temperature = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 2 }))

/** Who sent an input or an answer: an API token or a remote client principal. */
export const Sender = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("token"), tokenId: Id, name: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("remote"),
    remoteId: Id,
    connectionName: Schema.optionalKey(Id),
    label: Schema.String,
  }),
])

export type Sender = typeof Sender.Type

/** The always-available title that applies the global instruction and permission defaults. */
export const UNTITLED_TITLE = "untitled" as const

export const TitleKey = Schema.NonEmptyString

export type TitleKey = typeof TitleKey.Type

/** Selected model id, temperature, and reasoning effort. Null id is unconfigured; null temperature or effort uses the model default. */
export const ModelSelection = Schema.Struct({
  id: Schema.NullOr(Id),
  temperature: Schema.NullOr(Temperature),
  reasoningEffort: Schema.NullOr(Schema.String),
})

export type ModelSelection = typeof ModelSelection.Type

/** An agent's identity: its session, title, and model selection. */
export const Agent = Schema.Struct({
  sessionId: Id,
  title: TitleKey,
  model: ModelSelection,
})

export type Agent = typeof Agent.Type

/** A session-originated message's authored identity, taken from the executing AgentTurn. */
export const AgentSender = Schema.Struct({
  kind: Schema.Literal("session"),
  sessionId: Id,
  title: TitleKey,
  model: ModelSelection,
})

export type AgentSender = typeof AgentSender.Type

/** Who authored session content: an owner credential, or another session's AgentTurn. */
export const MessageSender = Schema.Union([Sender, AgentSender])

export type MessageSender = typeof MessageSender.Type

/** A session's applied title, model selection, and maximum checkpoint window size override. */
export const SessionSelection = Schema.Struct({
  title: TitleKey,
  model: ModelSelection,
  maxCheckpointWindowSize: Schema.NullOr(PositiveInt),
})

export type SessionSelection = typeof SessionSelection.Type

/** Remembered per-title model and checkpoint window settings on a session. */
export const TitleSettings = Schema.Struct({
  model: ModelSelection,
  maxCheckpointWindowSize: Schema.NullOr(PositiveInt),
})

export type TitleSettings = typeof TitleSettings.Type

/**
 * A request to change selected values. Omitted fields inherit. A null
 * model id clears the model; null temperature, reasoningEffort, or
 * maxCheckpointWindowSize returns to the model default.
 */
export const SelectionPatch = Schema.Struct({
  title: Schema.optionalKey(TitleKey),
  model: Schema.optionalKey(
    Schema.Struct({
      id: Schema.optionalKey(Schema.NullOr(Id)),
      temperature: Schema.optionalKey(Schema.NullOr(Temperature)),
      reasoningEffort: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
  maxCheckpointWindowSize: Schema.optionalKey(Schema.NullOr(PositiveInt)),
})

export type SelectionPatch = typeof SelectionPatch.Type

export const Activity = Schema.Literals(["working", "idle"])

export type Activity = typeof Activity.Type

/** The kinds of multi-turn workflows a session can run. */
export const WorkflowKind = Schema.Literals(["context_management"])

export type WorkflowKind = typeof WorkflowKind.Type

/** The session's active multi-turn workflow, or `none` when no workflow is running. */
export const ActiveWorkflow = Schema.Literals(["none", "context_management"])

export type ActiveWorkflow = typeof ActiveWorkflow.Type

/** The kinds of timeline entries: four the agent appends and four the harness writes. */
export const EntryKind = Schema.Literals(["open", "done", "decision", "problem", "compaction", "research", "answer", "handoff"])

export type EntryKind = typeof EntryKind.Type

/** A configured model: its `<provider>/<model>` id, display name, capabilities, and default settings. */
export const Model = Schema.Struct({
  id: Id,
  name: Schema.String,
  /** The model's context window, in tokens. */
  contextLimit: PositiveInt,
  /** The model's default maximum checkpoint window size, in tokens. */
  maxCheckpointWindowSize: PositiveInt,
  imageInput: Schema.Boolean,
  /** Whether the model accepts native PDF input. */
  pdfInput: Schema.Boolean,
  /** Whether the model accepts a temperature. */
  temperatureCapable: Schema.Boolean,
  /** The model entry's own temperature setting, if any. */
  temperature: Schema.NullOr(Temperature),
  /** The reasoning efforts the model lists; empty for a model without reasoning. */
  reasoningEfforts: Schema.Array(Schema.String),
  /** The model entry's own reasoning effort setting, if any. */
  reasoningEffort: Schema.NullOr(Schema.String),
})

export type Model = typeof Model.Type

export const SessionTitleSource = Schema.Literals(["auto", "user", "agent"])

export type SessionTitleSource = typeof SessionTitleSource.Type

export const BrowserSessionView = Schema.Literals(["window", "screencast", "none"])

export type BrowserSessionView = typeof BrowserSessionView.Type

/** Live-view metadata for the browserctl session bound to an ashe-agent session. */
export const BrowserSessionInfo = Schema.Struct({
  id: Id,
  provider: Schema.String,
  source: Schema.String,
  view: BrowserSessionView,
  takeover: Schema.Boolean,
  canTakeover: Schema.Boolean,
})

export type BrowserSessionInfo = typeof BrowserSessionInfo.Type

export const SessionSummary = Schema.Struct({
  id: Id,
  /** The session's own directory, its starting working directory. */
  sessionDir: Schema.String,
  /** The session's display title, or null before any title has been derived or set. */
  title: Schema.NullOr(Schema.String),
  /** Who owns the current title: automatic derivation/generation, the user, or an agent. */
  titleSource: SessionTitleSource,
  /** The session's current agent identity. */
  agent: Agent,
  /** The currently applied selection, including an explicitly null model. */
  selection: SessionSelection,
  /** The selection a running AgentTurn is using, or null while idle. */
  activeSelection: Schema.NullOr(SessionSelection),
  /** Remembered per-title settings for this session, keyed by title key. */
  titleSettings: Schema.Record(Schema.String, TitleSettings),
  /** Current coordinated activity, distinct from historical turn outcomes. */
  activity: Activity,
  createdAt: Timestamp,
  /** The number of the session's last persisted event; a subscriber that received it is caught up. */
  lastSeq: Count,
  /** Fork provenance when this session was forked from another session. */
  forkedFrom: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        sessionId: Id,
        runId: Schema.NullOr(Id),
      }),
    ),
  ),
  /** Currently bound browserctl session for this session, or null when none is open. */
  browserSession: Schema.optionalKey(Schema.NullOr(BrowserSessionInfo)),
})

export type SessionSummary = typeof SessionSummary.Type

export const InputMode = Schema.Literals(["steer", "queue"])

export type InputMode = typeof InputMode.Type

/** The message categories an agent subscription can select. */
export const MessageCategory = Schema.Literals(["agent_intermediate", "agent_final"])

export type MessageCategory = typeof MessageCategory.Type

/** A subscription's selection, with final replies only as the default. */
export const SubscriptionFilter = Schema.Struct({
  intermediateMessages: Schema.optionalKey(Schema.Boolean),
})

export type SubscriptionFilter = typeof SubscriptionFilter.Type

export const PermissionAnswer = Schema.Literals(["once", "always", "reject"])

export type PermissionAnswer = typeof PermissionAnswer.Type

/** How a tool call ended; every outcome but success is a failed result. */
export const ToolOutcome = Schema.Literals(["success", "failed", "canceled", "declined", "interrupted"])

export type ToolOutcome = typeof ToolOutcome.Type

/** A title file's state: present, absent, or refused with the reason. */
export const TitleFileState = Schema.Union([
  Schema.Struct({ state: Schema.Literal("present") }),
  Schema.Struct({ state: Schema.Literal("absent") }),
  Schema.Struct({ state: Schema.Literal("refused"), reason: Schema.String }),
])

/** Optional preferred model configuration attached to a title. */
export const PreferredModel = Schema.Struct({
  id: Id,
  temperature: Schema.optionalKey(Temperature),
  reasoningEffort: Schema.optionalKey(Schema.NonEmptyString),
})

export type PreferredModel = typeof PreferredModel.Type

/** Optional preferred model and checkpoint window settings attached to a title. */
export const PreferredSettings = Schema.Struct({
  model: Schema.optionalKey(PreferredModel),
  maxCheckpointWindowSize: Schema.optionalKey(PositiveInt),
})

export type PreferredSettings = typeof PreferredSettings.Type

/** A configured or client-registered title: its key, display label, description, provenance, toolsets, and optional preferred settings. */
export const Title = Schema.Struct({
  key: Id,
  /** The display title, such as "Code Reviewer" for `code-reviewer`. */
  title: Schema.String,
  /** The title's description, or null when none is set. */
  description: Schema.NullOr(Schema.String),
  /** Optional model and checkpoint window preferences suggested when selecting this title. */
  preferredSettings: Schema.NullOr(PreferredSettings),
  titleFile: TitleFileState,
  /** Whether this title comes from server configuration rather than a Harness Client provider. */
  builtin: Schema.Boolean,
  /** Stable Harness Client provider id when registered dynamically, else null. */
  providerId: Schema.NullOr(Id),
  /** Toolsets enabled when this title is active on a session. */
  toolsets: Schema.Array(Id),
})

export type Title = typeof Title.Type

/** One secondary timeline indexed for the session, exactly as shown to the agent. */
export const SecondaryTimelineItem = Schema.Struct({
  path: Schema.String,
  description: Schema.String,
})

export type SecondaryTimelineItem = typeof SecondaryTimelineItem.Type

/** One untrimmed primary timeline entry as shown to the agent. */
export const PrimaryTimelineItem = Schema.Struct({
  number: Seq,
  kind: EntryKind,
  rendered: Schema.String,
  checkpointWindowPosition: Seq,
  createdInCurrentCheckpointWindow: Schema.Boolean,
  resolvedBy: Schema.NullOr(Seq),
})

export type PrimaryTimelineItem = typeof PrimaryTimelineItem.Type

/** The secondary and primary timelines currently visible to the agent. */
export const SessionTimelines = Schema.Struct({
  currentCheckpointWindowPosition: Seq,
  secondaryTimelines: Schema.Array(SecondaryTimelineItem),
  primaryTimeline: Schema.Array(PrimaryTimelineItem),
  trimmedOpenCount: Count,
})

export type SessionTimelines = typeof SessionTimelines.Type

export const PermissionAction = Schema.Literals(["allow", "ask", "deny"])

export type PermissionAction = typeof PermissionAction.Type

/** One effective permission rule after base rules, title rules, and persisted grants are resolved. */
export const ResolvedPermissionRule = Schema.Struct({
  permission: Schema.String,
  pattern: Schema.String,
  action: PermissionAction,
  granted: Schema.Boolean,
})

export type ResolvedPermissionRule = typeof ResolvedPermissionRule.Type
