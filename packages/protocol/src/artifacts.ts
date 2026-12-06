import { Schema } from "effect"
import { Count, Id, Seq, Timestamp } from "./shared.ts"

/** Supported interactive artifact kinds. */
export const ArtifactKind = Schema.Literal("app")

export type ArtifactKind = typeof ArtifactKind.Type

/** Whether an app artifact is custom agent-authored TSX or a first-party built-in. */
export const ArtifactSource = Schema.Literals(["custom", "builtin"])

export type ArtifactSource = typeof ArtifactSource.Type

/** One interactive command declared by an artifact for client-side invocation. */
export const ArtifactCommandDeclaration = Schema.Struct({
  name: Id,
  description: Schema.String,
  inputSchema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
})

export type ArtifactCommandDeclaration = typeof ArtifactCommandDeclaration.Type

/** Summary metadata of one owner-scoped interactive artifact. */
export const ArtifactSummary = Schema.Struct({
  id: Id,
  kind: ArtifactKind,
  source: ArtifactSource,
  builtinType: Schema.NullOr(Id),
  title: Schema.String,
  description: Schema.String,
  currentRevision: Seq,
  stateVersion: Count,
  commands: Schema.Array(ArtifactCommandDeclaration),
  networkAllowlist: Schema.Array(Schema.String),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  linked: Schema.optionalKey(Schema.Boolean),
})

export type ArtifactSummary = typeof ArtifactSummary.Type

/** Full owner-scoped artifact metadata, durable JSON state, and optional latest source code. */
export const ArtifactDetail = Schema.Struct({
  id: Id,
  kind: ArtifactKind,
  source: ArtifactSource,
  builtinType: Schema.NullOr(Id),
  title: Schema.String,
  description: Schema.String,
  currentRevision: Seq,
  stateVersion: Count,
  commands: Schema.Array(ArtifactCommandDeclaration),
  networkAllowlist: Schema.Array(Schema.String),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  state: Schema.Unknown,
  sourceCode: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

export type ArtifactDetail = typeof ArtifactDetail.Type

/** A displayable app target inside a session's Secondary Window. */
export const WindowAppTarget = Schema.Struct({
  kind: Schema.Literal("app"),
  artifactId: Id,
})

export type WindowAppTarget = typeof WindowAppTarget.Type

/** A displayable session-retained document target (such as a PDF) inside a session's Secondary Window. */
export const WindowDocumentTarget = Schema.Struct({
  kind: Schema.Literal("document"),
  contentId: Id,
  referenceId: Id,
  title: Schema.String,
  mediaType: Schema.String,
})

export type WindowDocumentTarget = typeof WindowDocumentTarget.Type

/** Any displayable target a session's Secondary Window can show. */
export const SessionWindowTarget = Schema.Union([WindowAppTarget, WindowDocumentTarget])

export type SessionWindowTarget = typeof SessionWindowTarget.Type

/** Persisted per-session Secondary Window visibility and active target. */
export const SessionWindowState = Schema.Struct({
  sessionId: Id,
  isOpen: Schema.Boolean,
  activeTarget: Schema.NullOr(SessionWindowTarget),
  revision: Count,
  updatedAt: Timestamp,
})

export type SessionWindowState = typeof SessionWindowState.Type
