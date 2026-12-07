/**
 * Shared web-owned Artifact and Secondary Window contracts between
 * `packages/web/backend` and `packages/web/client`.
 */

export const WEB_ARTIFACTS_PATH = "/v1/web/artifacts"
export const WEB_SESSIONS_PATH = "/v1/web/sessions"

export const webArtifactBundlePath = (artifactId: string, revision: number): string =>
  `${WEB_ARTIFACTS_PATH}/${encodeURIComponent(artifactId)}/revisions/${revision}/bundle.js`

/** Supported custom interactive artifact kind. */
export type ArtifactKind = "app"

/** One interactive command declared by a custom TSX artifact for live client invocation. */
export type ArtifactCommandDeclaration = {
  readonly name: string
  readonly description: string
  readonly inputSchema?: Readonly<Record<string, unknown>>
}

/** Summary metadata of one owner-scoped custom TSX artifact. */
export type ArtifactSummary = {
  readonly id: string
  readonly kind: ArtifactKind
  readonly title: string
  readonly description: string
  readonly currentRevision: number
  readonly stateVersion: number
  readonly commands: ReadonlyArray<ArtifactCommandDeclaration>
  readonly networkAllowlist: ReadonlyArray<string>
  readonly createdAt: number
  readonly updatedAt: number
  readonly linked?: boolean
}

/** Full owner-scoped custom TSX artifact metadata, durable JSON state, and optional latest source code. */
export type ArtifactDetail = ArtifactSummary & {
  readonly state: unknown
  readonly sourceCode?: string | null
}

/** Result returned by a mounted Web Client for a live `artifact_interact mode="client"` command. */
export type ArtifactCommandResult =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false
      readonly code: "not_mounted" | "unknown_command" | "command_failed" | "timeout"
      readonly message: string
    }

/** A displayable custom TSX app target inside a session's Secondary Window. */
export type WindowAppTarget = {
  readonly kind: "app"
  readonly artifactId: string
}

/** A displayable session-retained document target (such as a PDF) inside a session's Secondary Window. */
export type WindowDocumentTarget = {
  readonly kind: "document"
  readonly contentId: string
  readonly referenceId: string
  readonly title: string
  readonly mediaType: string
}

/** A generic first-party built-in React app target rendered directly via `BuiltinAppRegistry`. */
export type WindowBuiltinTarget = {
  readonly kind: "builtin"
  readonly app: string
  readonly ref: string
  readonly title: string
  readonly focus?: Readonly<Record<string, unknown>>
}

/** Any displayable target a session's Secondary Window can show. */
export type SessionWindowTarget = WindowAppTarget | WindowDocumentTarget | WindowBuiltinTarget

/** Persisted per-session Secondary Window visibility and active target. */
export type SessionWindowState = {
  readonly sessionId: string
  readonly isOpen: boolean
  readonly activeTarget: SessionWindowTarget | null
  readonly revision: number
  readonly updatedAt: number
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0

/** Strictly validates an unknown value as a `SessionWindowTarget`, or returns null. */
export const parseSessionWindowTarget = (raw: unknown): SessionWindowTarget | null => {
  if (!isPlainObject(raw) || typeof raw.kind !== "string") return null
  if (raw.kind === "app") {
    const keys = Object.keys(raw)
    if (keys.some((key) => key !== "kind" && key !== "artifactId")) return null
    if (!isNonEmptyString(raw.artifactId)) return null
    return { kind: "app", artifactId: raw.artifactId }
  }
  if (raw.kind === "document") {
    const keys = Object.keys(raw)
    if (keys.some((key) => key !== "kind" && key !== "contentId" && key !== "referenceId" && key !== "title" && key !== "mediaType")) {
      return null
    }
    if (
      !isNonEmptyString(raw.contentId) ||
      !isNonEmptyString(raw.referenceId) ||
      typeof raw.title !== "string" ||
      !isNonEmptyString(raw.mediaType)
    ) {
      return null
    }
    return {
      kind: "document",
      contentId: raw.contentId,
      referenceId: raw.referenceId,
      title: raw.title,
      mediaType: raw.mediaType,
    }
  }
  if (raw.kind === "builtin") {
    const keys = Object.keys(raw)
    if (keys.some((key) => key !== "kind" && key !== "app" && key !== "ref" && key !== "title" && key !== "focus")) {
      return null
    }
    if (!isNonEmptyString(raw.app) || !isNonEmptyString(raw.ref) || typeof raw.title !== "string") {
      return null
    }
    if (raw.focus !== undefined && !isPlainObject(raw.focus)) return null
    return {
      kind: "builtin",
      app: raw.app,
      ref: raw.ref,
      title: raw.title,
      ...(raw.focus === undefined ? {} : { focus: raw.focus }),
    }
  }
  return null
}

/** Validates an unknown value as an `ArtifactCommandResult`, or returns null. */
export const parseArtifactCommandResult = (raw: unknown): ArtifactCommandResult | null => {
  if (!isPlainObject(raw) || typeof raw.ok !== "boolean") return null
  if (raw.ok === true) {
    return { ok: true, value: raw.value === undefined ? null : raw.value }
  }
  const code = raw.code
  if (code !== "not_mounted" && code !== "unknown_command" && code !== "command_failed" && code !== "timeout") {
    return null
  }
  if (typeof raw.message !== "string") return null
  return { ok: false, code, message: raw.message }
}
