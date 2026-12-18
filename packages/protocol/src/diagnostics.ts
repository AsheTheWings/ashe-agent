import { Schema } from "effect"
import { ContextComponent, RepresentationRef } from "./items.ts"
import { Count, Id, Seq, Timestamp } from "./shared.ts"

/** Provider usage is attributed separately from the recorded input estimate. */
export const ProviderUsage = Schema.Struct({
  inputTokens: Schema.NullOr(Count),
  outputTokens: Schema.NullOr(Count),
  totalTokens: Schema.NullOr(Count),
  reasoningTokens: Schema.NullOr(Count),
  cachedTokens: Schema.NullOr(Count),
})

export type ProviderUsage = typeof ProviderUsage.Type

/** Stored provider-reported usage for one model call; nulls stay unknown. */
export const ModelCallUsage = Schema.Struct({
  modelCallId: Id,
  providerUsage: ProviderUsage,
})

export type ModelCallUsage = typeof ModelCallUsage.Type

/** Summary of one checkpoint window of a session for diagnostic navigation. */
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
  byteLength: Count,
})

export type CheckpointWindowSnapshotSummary = typeof CheckpointWindowSnapshotSummary.Type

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
    component: ContextComponent,
    byteLength: Count,
  }),
])

export type CheckpointWindowDeveloperPart = typeof CheckpointWindowDeveloperPart.Type

/** One ordered item inside a committed checkpoint window snapshot. */
export const CheckpointWindowSnapshotItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("system"),
    sourceEntryId: Schema.NullOr(Id),
    contentId: Id,
    byteLength: Count,
  }),
  Schema.Struct({
    kind: Schema.Literal("developer"),
    sourceEntryIds: Schema.Array(Id),
    parts: Schema.Array(CheckpointWindowDeveloperPart),
    byteLength: Count,
  }),
  Schema.Struct({
    kind: Schema.Literal("user"),
    sourceEntryId: Id,
    byteLength: Count,
    attachments: Schema.Array(ContextMediaProjection),
  }),
  Schema.Struct({
    kind: Schema.Literal("reasoning"),
    sourceEntryId: Schema.NullOr(Id),
    modelCallId: Schema.NullOr(Id),
    opaque: Schema.Boolean,
    byteLength: Count,
  }),
  Schema.Struct({
    kind: Schema.Literal("assistant"),
    sourceEntryId: Id,
    modelCallId: Schema.NullOr(Id),
    byteLength: Count,
  }),
  Schema.Struct({
    kind: Schema.Literal("tool"),
    sourceEntryId: Id,
    modelCallId: Schema.NullOr(Id),
    resultCleared: Schema.Boolean,
    inputByteLength: Count,
    resultByteLength: Count,
    resultMedia: Schema.Array(ContextMediaProjection),
  }),
])

export type CheckpointWindowSnapshotItem = typeof CheckpointWindowSnapshotItem.Type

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

/** The ordered diagnostic snapshot retained for one successful model call in a checkpoint window. */
export const CheckpointWindowSnapshot = Schema.Struct({
  id: Id,
  modelCallId: Id,
  turnId: Id,
  checkpointWindowPosition: Seq,
  committedAt: Timestamp,
  tools: Schema.Array(OfferedToolDefinition),
  items: Schema.Array(CheckpointWindowSnapshotItem),
  measurement: MeasurementFields,
})

export type CheckpointWindowSnapshot = typeof CheckpointWindowSnapshot.Type
