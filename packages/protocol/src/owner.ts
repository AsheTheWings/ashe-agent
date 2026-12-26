import { Schema } from "effect"
import { Count, Id, PermissionAction, Seq, Sender, Timestamp } from "./shared.ts"

export const OWNER_IDENTITY_PATH = "/v1/auth/identity"
export const RETAINED_CONTENT_PATH = "/v1/content"
export const STAGED_UPLOAD_CONTENT_PATH = "/v1/uploads"
export const BROWSER_LIVE_PATH_PREFIX = "/v1/browser"

/** GET /v1/auth/identity: the authenticated owner and the credential's actual expiry. */
export const OwnerIdentity = Schema.Struct({
  principal: Sender,
  /** Null explicitly means a non-expiring API credential. */
  credentialExpiresAt: Schema.NullOr(Timestamp),
  /** The opaque durable identity of the retained harness database. */
  harnessId: Id,
})

export type OwnerIdentity = typeof OwnerIdentity.Type

export const RetainedRepresentationKind = Schema.Literals([
  "original",
  "text",
  "image",
  "pdf-page",
  "converted-text",
])

export type RetainedRepresentationKind = typeof RetainedRepresentationKind.Type

export const RetainedRepresentation = Schema.Struct({
  representationId: Id,
  kind: RetainedRepresentationKind,
  mediaType: Schema.String,
  digest: Schema.String,
  byteLength: Count,
  /** The attachment name when this representation came from one; null for a rendered provider input. */
  filename: Schema.NullOr(Schema.String),
  /** One-based source page for a PDF page representation. */
  page: Schema.NullOr(Seq),
  transformation: Schema.NullOr(Schema.String),
  /** Bounded renderer or conversion metadata for this representation. */
  metadata: Schema.Unknown,
})

export type RetainedRepresentation = typeof RetainedRepresentation.Type

/** Metadata returned before an authenticated retained-content download. */
export const RetainedContent = Schema.Struct({
  contentId: Id,
  referenceId: Id,
  sessionId: Id,
  available: Schema.Boolean,
  representations: Schema.Array(RetainedRepresentation),
})

export type RetainedContent = typeof RetainedContent.Type

export const RetainedContentUnavailable = Schema.Struct({
  code: Schema.Literals(["not_found", "representation_unavailable"]),
  message: Schema.String,
})

export type RetainedContentUnavailable = typeof RetainedContentUnavailable.Type

/** A persisted always-approval scoped to one session and one title. */
export const ApprovalGrant = Schema.Struct({
  sessionId: Id,
  title: Id,
  position: Seq,
  permission: Schema.String,
  pattern: Schema.String,
  action: Schema.optionalKey(PermissionAction),
})

export type ApprovalGrant = typeof ApprovalGrant.Type

/** Effective action rolled up across a namespace, capability, or skill set. */
export const EffectiveAccessAction = Schema.Literals(["allow", "ask", "deny", "mixed"])

export type EffectiveAccessAction = typeof EffectiveAccessAction.Type

/** Origin layer that contributed an effective access rule. */
export const AccessRuleSource = Schema.Literals(["global", "title", "session"])

export type AccessRuleSource = typeof AccessRuleSource.Type

/** Runtime connectivity health for an external or connected tool namespace. */
export const NamespaceHealth = Schema.Struct({
  status: Schema.Literals(["ok", "degraded", "error"]),
  detail: Schema.optionalKey(Schema.String),
})

export type NamespaceHealth = typeof NamespaceHealth.Type

/** One effective rule entry with its originating precedence layer. */
export const AccessRuleEntry = Schema.Struct({
  permission: Schema.String,
  pattern: Schema.String,
  action: PermissionAction,
  source: AccessRuleSource,
})

export type AccessRuleEntry = typeof AccessRuleEntry.Type

/** Session-scoped permission override input item. */
export const SessionPermissionRuleInput = Schema.Struct({
  permission: Schema.String,
  pattern: Schema.String,
  action: PermissionAction,
})

export type SessionPermissionRuleInput = typeof SessionPermissionRuleInput.Type

/** Access state for one tool namespace in the active session. */
export const ToolNamespaceAccess = Schema.Struct({
  namespace: Schema.String,
  mode: Schema.Literals(["direct", "codemode"]),
  permissions: Schema.Array(Schema.String),
  effectiveAction: EffectiveAccessAction,
  isOverridden: Schema.Boolean,
  subRules: Schema.optionalKey(Schema.Array(AccessRuleEntry)),
  health: Schema.optionalKey(NamespaceHealth),
})

export type ToolNamespaceAccess = typeof ToolNamespaceAccess.Type

/** Access state for one secondary capability declared via tool extra permissions. */
export const CapabilityAccess = Schema.Struct({
  permission: Schema.String,
  explicitAsk: Schema.Boolean,
  effectiveAction: EffectiveAccessAction,
  isOverridden: Schema.Boolean,
  subRules: Schema.optionalKey(Schema.Array(AccessRuleEntry)),
})

export type CapabilityAccess = typeof CapabilityAccess.Type

/** Effective access state for one discovered skill. */
export const SkillAccessItem = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  effectiveAction: PermissionAction,
  isOverridden: Schema.Boolean,
})

export type SkillAccessItem = typeof SkillAccessItem.Type

/** Aggregated access state for all discovered skills. */
export const SkillAccessSummary = Schema.Struct({
  effectiveAction: EffectiveAccessAction,
  isOverridden: Schema.Boolean,
  items: Schema.Array(SkillAccessItem),
})

export type SkillAccessSummary = typeof SkillAccessSummary.Type

/** Complete session access inventory across tool namespaces, capabilities, and skills. */
export const SessionAccessSnapshot = Schema.Struct({
  namespaces: Schema.Array(ToolNamespaceAccess),
  capabilities: Schema.Array(CapabilityAccess),
  skills: SkillAccessSummary,
})

export type SessionAccessSnapshot = typeof SessionAccessSnapshot.Type

/** A draft-owned resumable upload before input acceptance claims it. */
export const UploadStatus = Schema.Struct({
  uploadId: Id,
  draftId: Id,
  filename: Schema.String,
  mediaType: Schema.String,
  offset: Count,
  size: Schema.NullOr(Count),
  digest: Schema.NullOr(Schema.String),
  createdAt: Timestamp,
  expiresAt: Timestamp,
  claimed: Schema.Boolean,
  /** The retained attachment identity once finalization succeeded. */
  attachmentId: Schema.optionalKey(Id),
  /** The retained content identity once finalization succeeded. */
  contentId: Schema.optionalKey(Id),
})

export type UploadStatus = typeof UploadStatus.Type

/** A retained attachment identity accepted into pending or admitted input. */
export const RetainedAttachmentRef = Schema.Struct({
  attachmentId: Id,
  contentId: Id,
  representationId: Id,
  name: Schema.String,
  mediaType: Schema.String,
  digest: Schema.String,
  /** Optional host path when staged directly from a host or workspace file. */
  sourcePath: Schema.optionalKey(Schema.String),
})

export type RetainedAttachmentRef = typeof RetainedAttachmentRef.Type

/** Outcome of attempting to stage a host or workspace file path as a draft attachment. */
export const StagePathResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("staged"),
    upload: UploadStatus,
    attachment: RetainedAttachmentRef,
  }),
  Schema.Struct({
    kind: Schema.Literal("not_attachable"),
    reason: Schema.Literals(["not_found", "not_file", "unsupported_type", "no_session_workspace", "refused"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("rejected"),
    message: Schema.String,
  }),
])

export type StagePathResult = typeof StagePathResult.Type

export const PathCompletionEntryKind = Schema.Literals(["file", "directory"])

export type PathCompletionEntryKind = typeof PathCompletionEntryKind.Type

/** One file or directory candidate returned for composer `@` path autocomplete. */
export const PathCompletionItem = Schema.Struct({
  /** Path string to display and insert (relative to sessionDir, or absolute/~/ for host paths). */
  path: Schema.String,
  /** Final path component (basename). */
  name: Schema.String,
  kind: PathCompletionEntryKind,
  /** Sorted, deduplicated character indices into `path` matching the query. */
  indices: Schema.Array(Count),
})

export type PathCompletionItem = typeof PathCompletionItem.Type

/** Bounded result set for composer `@` host/workspace path completion. */
export const PathCompletionResult = Schema.Struct({
  query: Schema.String,
  items: Schema.Array(PathCompletionItem),
  truncated: Schema.Boolean,
})

export type PathCompletionResult = typeof PathCompletionResult.Type
