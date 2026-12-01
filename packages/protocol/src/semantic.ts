import { Schema } from "effect"
import {
  AgentProfile,
  AgentTitle,
  Count,
  EntryKind,
  Id,
  MessageSender,
  ModelSettings,
  SelectionPatch,
  Seq,
  Timestamp,
} from "./shared.ts"

/** Who originally authored content, independent of the session that now owns it. */
export const Authorship = Schema.Struct({
  sessionId: Id,
  agentTitle: AgentTitle,
  modelId: Schema.NullOr(Id),
})

export type Authorship = typeof Authorship.Type

/** Whether retained history was authored locally or inherited from another session. */
export const HistoryOwnership = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("local") }),
  Schema.Struct({
    kind: Schema.Literal("inherited"),
    sourceSessionId: Id,
    sourceEntryId: Id,
  }),
])

export type HistoryOwnership = typeof HistoryOwnership.Type

export const TurnOutcome = Schema.Literals(["completed", "failed", "cancelled", "interrupted"])

export type TurnOutcome = typeof TurnOutcome.Type

/** One immutable admitted UserTurn and its following AgentTurn. */
export const Turn = Schema.Struct({
  id: Id,
  position: Seq,
  admittedAt: Timestamp,
  /** Ordered content identities admitted into the UserTurn. */
  inputEntryIds: Schema.Array(Id),
  /** User messages in their admitted order. */
  userMessageIds: Schema.Array(Id),
  /** The effective selection established at this UserTurn boundary. */
  profile: AgentProfile,
  /** The immutable applied-settings revision referenced by this turn. */
  settingsRevision: Id,
  /** Null while the AgentTurn is unsettled. */
  outcome: Schema.NullOr(TurnOutcome),
  /** Whether this turn is context-maintenance work, identified by its developer boundary. */
  contextMaintenance: Schema.Boolean,
})

export type Turn = typeof Turn.Type

/** A text value owned by the protocol rather than a model library's stored serialization. */
export const TextContent = Schema.Struct({
  id: Id,
  kind: Schema.Literal("text"),
  text: Schema.String,
})

export type TextContent = typeof TextContent.Type

/** A retained representation shared by immutable content references. */
export const RepresentationRef = Schema.Struct({
  representationId: Id,
  contentId: Id,
  mediaType: Schema.String,
  digest: Schema.String,
  /** The transformation that produced this representation, or null for the retained original. */
  transformation: Schema.NullOr(Schema.String),
})

export type RepresentationRef = typeof RepresentationRef.Type

/** A structured value retains its program shape beside its model-facing representation. */
export const StructuredContent = Schema.Struct({
  id: Id,
  kind: Schema.Literal("structured"),
  value: Schema.Unknown,
})

export type StructuredContent = typeof StructuredContent.Type

export const UserContentPart = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("attachment"),
    attachmentId: Id,
    name: Schema.String,
    content: RepresentationRef,
  }),
])

export type UserContentPart = typeof UserContentPart.Type

export const AgentContentPart = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("media"),
    name: Schema.String,
    content: RepresentationRef,
  }),
])

export type AgentContentPart = typeof AgentContentPart.Type

export const SemanticDeveloperComponent = Schema.Struct({
  id: Id,
  type: Schema.Literals(["seed", "state", "notification", "title", "global", "transcript", "attachments"]),
  heading: Schema.String,
  text: Schema.String,
  source: Schema.optionalKey(Schema.String),
})

export type SemanticDeveloperComponent = typeof SemanticDeveloperComponent.Type

export const AgentToolOutcome = Schema.Literals(["success", "failed", "canceled", "declined", "interrupted"])

export type AgentToolOutcome = typeof AgentToolOutcome.Type

/** One AgentTool invocation and its correlated lifecycle. */
export const AgentTool = Schema.Struct({
  id: Id,
  kind: Schema.Literal("agent-tool"),
  modelCallId: Schema.NullOr(Id),
  providerCallId: Schema.NullOr(Id),
  parentInvocationId: Schema.NullOr(Id),
  name: Schema.String,
  arguments: StructuredContent,
  startedAt: Schema.NullOr(Timestamp),
  settledAt: Schema.NullOr(Timestamp),
  outcome: Schema.NullOr(AgentToolOutcome),
  result: Schema.NullOr(
    Schema.Struct({
      content: Schema.Array(
        Schema.Union([
          TextContent,
          Schema.Struct({
            id: Id,
            kind: Schema.Literal("media"),
            name: Schema.String,
            content: RepresentationRef,
          }),
        ]),
      ),
      structured: Schema.NullOr(StructuredContent),
    }),
  ),
  /** Retained producer captures owned by this tool entry. */
  captures: Schema.Array(Schema.suspend(() => CaptureReference)),
})

export type AgentTool = typeof AgentTool.Type

const entryFields = {
  id: Id,
  /** The retained content identity of this entry's canonical body. */
  contentId: Id,
  position: Seq,
  turnId: Schema.NullOr(Id),
  authorship: Authorship,
  ownership: HistoryOwnership,
  createdAt: Timestamp,
}

/** Canonical conversation content. Provider replay state is retained separately. */
export const SemanticEntry = Schema.Union([
  Schema.Struct({ ...entryFields, kind: Schema.Literal("system-message"), content: TextContent }),
  Schema.Struct({
    ...entryFields,
    kind: Schema.Literal("developer-message"),
    components: Schema.Array(SemanticDeveloperComponent),
  }),
  Schema.Struct({
    ...entryFields,
    kind: Schema.Literal("user-message"),
    inputId: Schema.optionalKey(Id),
    sender: Schema.optionalKey(MessageSender),
    parts: Schema.Array(UserContentPart),
  }),
  Schema.Struct({
    ...entryFields,
    kind: Schema.Literal("agent-message"),
    modelCallId: Schema.NullOr(Id),
    parts: Schema.Array(AgentContentPart),
  }),
  Schema.Struct({
    ...entryFields,
    kind: Schema.Literal("agent-thought"),
    modelCallId: Schema.NullOr(Id),
    text: Schema.String,
  }),
  Schema.Struct({ ...entryFields, kind: Schema.Literal("agent-tool"), tool: AgentTool }),
])

export type SemanticEntry = typeof SemanticEntry.Type

/** A retained body a page omits, addressed by its owning entry. */
export const EntryBodyReference = Schema.Struct({
  contentId: Id,
  referenceId: Id,
  byteLength: Count,
})

export type EntryBodyReference = typeof EntryBodyReference.Type

/** One paged entry and the reference to its body when the page omitted it. */
export const SemanticPageEntry = Schema.Struct({
  entry: SemanticEntry,
  body: Schema.NullOr(EntryBodyReference),
})

export type SemanticPageEntry = typeof SemanticPageEntry.Type

/** Summary of one checkpoint window of a session for window-level navigation. */
export const CheckpointWindowSummary = Schema.Struct({
  position: Seq,
  snapshotCount: Count,
  latestSnapshotId: Schema.NullOr(Id),
  createdAt: Timestamp,
  latestCommittedAt: Schema.NullOr(Timestamp),
})

export type CheckpointWindowSummary = typeof CheckpointWindowSummary.Type

/** A successful checkpoint window snapshot without its potentially large item body. */
export const CheckpointWindowSnapshotSummary = Schema.Struct({
  id: Id,
  modelCallId: Id,
  turnId: Id,
  checkpointWindowPosition: Seq,
  committedAt: Timestamp,
  itemCount: Count,
  toolCount: Count,
  body: EntryBodyReference,
})

export type CheckpointWindowSnapshotSummary = typeof CheckpointWindowSnapshotSummary.Type

/** Stored provider-reported usage for one model call; nulls stay unknown. */
export const ModelCallUsage = Schema.Struct({
  modelCallId: Id,
  providerUsage: Schema.suspend(() => ProviderUsage),
})

export type ModelCallUsage = typeof ModelCallUsage.Type

/** A typed entry-owned retained producer capture, distinct from the model preview. */
export const CaptureReference = Schema.Struct({
  contentId: Id,
  name: Schema.String,
  mediaType: Schema.String,
  byteLength: Count,
  captureLossBytes: Count,
})

export type CaptureReference = typeof CaptureReference.Type

/** The provider response grouping retained with committed output and opaque replay state. */
export const ModelResponse = Schema.Struct({
  id: Id,
  modelCallId: Id,
  entryIds: Schema.Array(Id),
  toolInvocationIds: Schema.Array(Id),
  providerReplay: Schema.Unknown,
})

export type ModelResponse = typeof ModelResponse.Type

/** One tool offered to the model on a committed call. */
export const OfferedToolDefinition = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  parameters: Schema.Unknown,
})

export type OfferedToolDefinition = typeof OfferedToolDefinition.Type

/** How one attachment or tool-result media part reached the model on a call. */
export const ContextMediaProjection = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("representation"),
    name: Schema.String,
    content: RepresentationRef,
    byteLength: Count,
    mediaKind: Schema.Literals(["text", "image", "pdf"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("placeholder"),
    name: Schema.String,
    reason: Schema.String,
  }),
])

export type ContextMediaProjection = typeof ContextMediaProjection.Type

/** One ordered constituent part of a rendered `<developer>` block inside a checkpoint window snapshot. */
export const CheckpointWindowDeveloperPart = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("entry"),
    sourceEntryId: Id,
    byteLength: Count,
  }),
  Schema.Struct({
    kind: Schema.Literal("component"),
    sourceEntryIds: Schema.Array(Id),
    component: SemanticDeveloperComponent,
    byteLength: Count,
  }),
])

export type CheckpointWindowDeveloperPart = typeof CheckpointWindowDeveloperPart.Type

/** One ordered semantic item inside a committed checkpoint window snapshot. */
export const CheckpointWindowSnapshotItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("system-message"),
    sourceEntryId: Schema.NullOr(Id),
    contentId: Id,
    byteLength: Count,
  }),
  Schema.Struct({
    kind: Schema.Literal("developer-message"),
    sourceEntryIds: Schema.Array(Id),
    parts: Schema.Array(CheckpointWindowDeveloperPart),
    byteLength: Count,
  }),
  Schema.Struct({
    kind: Schema.Literal("user-message"),
    sourceEntryId: Id,
    byteLength: Count,
    attachments: Schema.Array(ContextMediaProjection),
  }),
  Schema.Struct({
    kind: Schema.Literal("agent-thought"),
    sourceEntryId: Schema.NullOr(Id),
    modelCallId: Schema.NullOr(Id),
    opaque: Schema.Boolean,
    byteLength: Count,
  }),
  Schema.Struct({
    kind: Schema.Literal("agent-message"),
    sourceEntryId: Id,
    modelCallId: Schema.NullOr(Id),
    byteLength: Count,
  }),
  Schema.Struct({
    kind: Schema.Literal("agent-tool"),
    sourceEntryId: Id,
    modelCallId: Schema.NullOr(Id),
    resultCleared: Schema.Boolean,
    inputByteLength: Count,
    resultByteLength: Count,
    resultMedia: Schema.Array(ContextMediaProjection),
  }),
])

export type CheckpointWindowSnapshotItem = typeof CheckpointWindowSnapshotItem.Type

/** The ordered semantic snapshot retained for one successful model call in a checkpoint window. */
export const CheckpointWindowSnapshot = Schema.Struct({
  id: Id,
  modelCallId: Id,
  turnId: Id,
  checkpointWindowPosition: Seq,
  committedAt: Timestamp,
  tools: Schema.Array(OfferedToolDefinition),
  items: Schema.Array(CheckpointWindowSnapshotItem),
  measurement: Schema.suspend(() => MeasurementFields),
})

export type CheckpointWindowSnapshot = typeof CheckpointWindowSnapshot.Type

export const MeasurementBasis = Schema.Literals([
  "ashe-agent-text-v1",
  "configured-image-allowance",
  "configured-pdf-allowance",
  "provider-reported",
  "unavailable",
])

export type MeasurementBasis = typeof MeasurementBasis.Type

/** One contribution's measured or allowed token count and its coverage. */
export const ContributionMeasurement = Schema.Struct({
  contributionPosition: Count,
  basis: MeasurementBasis,
  methodVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  tokens: Schema.NullOr(Count),
  representationIds: Schema.Array(Id),
  unavailableReason: Schema.optionalKey(Schema.String),
})

export type ContributionMeasurement = typeof ContributionMeasurement.Type

/** The fields of a shared estimate; `Measurement` adds their consistency filter. */
export const MeasurementFields = Schema.Struct({
  method: Schema.Literal("ashe-agent-estimator"),
  methodVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  purpose: Schema.Literals(["execution", "analysis"]),
  coverage: Schema.Literals(["complete", "partial"]),
  knownSubtotal: Count,
  contributions: Schema.Array(ContributionMeasurement),
  unavailable: Schema.Array(
    Schema.Struct({
      contributionPosition: Count,
      reason: Schema.String,
    }),
  ),
})

/** A shared estimate that never presents unknown contributions as zero. */
export const Measurement = MeasurementFields.check(
  Schema.makeFilter(
    (measurement: {
      readonly coverage: string
      readonly knownSubtotal: number
      readonly contributions: ReadonlyArray<{
        readonly contributionPosition: number
        readonly basis: string
        readonly tokens: number | null
        readonly unavailableReason?: string
      }>
      readonly unavailable: ReadonlyArray<{ readonly contributionPosition: number; readonly reason: string }>
    }) => {
      let known = 0
      const unavailable = new Set<number>()
      for (const contribution of measurement.contributions) {
        if (contribution.basis === "unavailable") {
          if (contribution.tokens !== null) return "an unavailable contribution has no token count"
          if (contribution.unavailableReason === undefined || contribution.unavailableReason.trim() === "") {
            return "an unavailable contribution names why it is unavailable"
          }
          unavailable.add(contribution.contributionPosition)
        } else {
          if (contribution.tokens === null) return "a measured contribution has a token count"
          if (contribution.unavailableReason !== undefined) return "a measured contribution has no unavailable reason"
          known += contribution.tokens
        }
      }
      if (known !== measurement.knownSubtotal) return "knownSubtotal is the sum of measured contributions"
      const reported = new Set<number>()
      for (const entry of measurement.unavailable) {
        if (reported.has(entry.contributionPosition)) return "an unavailable contribution is reported once"
        if (!unavailable.has(entry.contributionPosition)) return "unavailable entries name unavailable contributions"
        if (entry.reason.trim() === "") return "an unavailable contribution names why it is unavailable"
        reported.add(entry.contributionPosition)
      }
      if (measurement.coverage === "complete") {
        return unavailable.size === 0 && reported.size === 0 ? true : "complete coverage has no unavailable contributions"
      }
      return unavailable.size > 0 && reported.size === unavailable.size
        ? true
        : "partial coverage reports every unavailable contribution"
    },
  ),
)

export type Measurement = typeof Measurement.Type

/** Canonical semantic history and every successful checkpoint window snapshot retained for a session. */
export const SemanticHistory = Schema.Struct({
  sessionId: Id,
  turns: Schema.Array(Turn),
  entries: Schema.Array(SemanticEntry),
  snapshots: Schema.Array(CheckpointWindowSnapshot),
})

export type SemanticHistory = typeof SemanticHistory.Type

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

/** One effective permission rule after base rules, agent rules, and persisted grants are resolved. */
export const ResolvedPermissionRule = Schema.Struct({
  permission: Schema.String,
  pattern: Schema.String,
  action: PermissionAction,
  granted: Schema.Boolean,
})

export type ResolvedPermissionRule = typeof ResolvedPermissionRule.Type

/** Provider usage is attributed separately from the recorded input estimate. */
export const ProviderUsage = Schema.Struct({
  inputTokens: Schema.NullOr(Count),
  outputTokens: Schema.NullOr(Count),
  totalTokens: Schema.NullOr(Count),
  reasoningTokens: Schema.NullOr(Count),
  cachedTokens: Schema.NullOr(Count),
})

export type ProviderUsage = typeof ProviderUsage.Type

/** The immutable effective values for one UserTurn or copied turn. */
export const AppliedSettingsRevision = Schema.Struct({
  id: Id,
  sessionId: Id,
  revision: Seq,
  settings: ModelSettings,
  agentTitle: AgentTitle,
  appliedAt: Timestamp,
})

export type AppliedSettingsRevision = typeof AppliedSettingsRevision.Type

export const SelectionChange = Schema.Struct({
  patch: SelectionPatch,
  inputId: Id,
  settingsRevisionId: Schema.NullOr(Id),
})

export type SelectionChange = typeof SelectionChange.Type
