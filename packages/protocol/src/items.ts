import { Schema } from "effect"
import {
  Agent,
  Count,
  Id,
  MessageSender,
  Seq,
  SessionSelection,
  Timestamp,
  ToolOutcome,
  WorkflowKind,
} from "./shared.ts"

/** Who originally authored content, independent of the session that now owns it. */
export const Authorship = Agent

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
  selection: SessionSelection,
  /** The immutable applied selection revision referenced by this turn. */
  selectionRevision: Id,
  /** Null while the AgentTurn is unsettled. */
  outcome: Schema.NullOr(TurnOutcome),
  /** The multi-turn workflow this turn belongs to, or null for ordinary turns. */
  workflow: Schema.NullOr(WorkflowKind),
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
    /** Original Markdown image path or `content://` URI when snapshotted from an inline image reference. */
    source: Schema.optionalKey(Schema.String),
    /** Stored content reference id for `/v1/content/<sessionId>/<contentId>/<referenceId>` when resolved from `content://`. */
    referenceId: Schema.optionalKey(Id),
    /** Optional opaque JSON metadata associated with a `content://` stored image. */
    metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
])

export type AgentContentPart = typeof AgentContentPart.Type

export const ContextComponent = Schema.Struct({
  id: Id,
  type: Schema.Literals(["seed", "state", "notification", "title", "global", "transcript", "attachments"]),
  heading: Schema.String,
  text: Schema.String,
  source: Schema.optionalKey(Schema.String),
})

export type ContextComponent = typeof ContextComponent.Type

/** A typed entry-owned retained producer capture, distinct from the model preview. */
export const CaptureReference = Schema.Struct({
  contentId: Id,
  name: Schema.String,
  mediaType: Schema.String,
  byteLength: Count,
  captureLossBytes: Count,
})

export type CaptureReference = typeof CaptureReference.Type

/** One tool invocation and its correlated lifecycle. */
export const ToolItem = Schema.Struct({
  id: Id,
  modelCallId: Schema.NullOr(Id),
  providerCallId: Schema.NullOr(Id),
  parentInvocationId: Schema.NullOr(Id),
  name: Schema.String,
  arguments: StructuredContent,
  startedAt: Schema.NullOr(Timestamp),
  settledAt: Schema.NullOr(Timestamp),
  outcome: Schema.NullOr(ToolOutcome),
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
  captures: Schema.Array(CaptureReference),
})

export type ToolItem = typeof ToolItem.Type

const committedItemFields = {
  id: Id,
  /** The retained content identity of this item's canonical body. */
  contentId: Id,
  position: Seq,
  turnId: Schema.NullOr(Id),
  authorship: Authorship,
  ownership: HistoryOwnership,
  createdAt: Timestamp,
}

const provisionalItemFields = {
  id: Id,
  /** Null until whole-response or entry commitment assigns canonical content storage. */
  contentId: Schema.NullOr(Id),
  /** Null while streaming before SQLite commitment assigns a sequential position. */
  position: Schema.NullOr(Seq),
  turnId: Schema.NullOr(Id),
  authorship: Authorship,
  ownership: HistoryOwnership,
  createdAt: Timestamp,
}

const itemVariants = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.Union([
    Schema.Struct({ ...fields, kind: Schema.Literal("system"), content: TextContent }),
    Schema.Struct({
      ...fields,
      kind: Schema.Literal("developer"),
      components: Schema.Array(ContextComponent),
    }),
    Schema.Struct({
      ...fields,
      kind: Schema.Literal("user"),
      inputId: Schema.optionalKey(Id),
      sender: Schema.optionalKey(MessageSender),
      parts: Schema.Array(UserContentPart),
    }),
    Schema.Struct({
      ...fields,
      kind: Schema.Literal("assistant"),
      modelCallId: Schema.NullOr(Id),
      parts: Schema.Array(AgentContentPart),
    }),
    Schema.Struct({
      ...fields,
      kind: Schema.Literal("reasoning"),
      modelCallId: Schema.NullOr(Id),
      text: Schema.String,
    }),
    Schema.Struct({ ...fields, kind: Schema.Literal("tool"), tool: ToolItem }),
  ])

/** Canonical committed conversation item shared by live `ITEM_COMPLETED` events and `session.items.*` reads. */
export const SessionItem = itemVariants(committedItemFields)

export type SessionItem = typeof SessionItem.Type

/** In-flight streaming item carried by `ITEM_STARTED` prior to SQLite commitment. */
export const ProvisionalSessionItem = itemVariants(provisionalItemFields)

export type ProvisionalSessionItem = typeof ProvisionalSessionItem.Type
