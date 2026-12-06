import type { Database } from "bun:sqlite"
import type {
  ArtifactCommandDeclaration,
  ArtifactDetail,
  ArtifactSummary,
  SessionWindowState,
  SessionWindowTarget,
} from "@ashe-agent/protocol"
import type { FileState } from "../sessions/file-state.ts"

export type ArtifactStoreErrorCode = "not_found" | "conflict" | "invalid" | "limit"

export class ArtifactStoreError extends Error {
  constructor(
    readonly code: ArtifactStoreErrorCode,
    message: string,
  ) {
    super(message)
  }
}

interface ArtifactRow {
  readonly id: string
  readonly kind: "app"
  readonly source: "custom" | "builtin"
  readonly builtin_type: string | null
  readonly title: string
  readonly description: string
  readonly current_revision: number
  readonly state_json: string
  readonly state_version: number
  readonly commands_json: string
  readonly network_allowlist_json: string
  readonly created_at: number
  readonly updated_at: number
  readonly linked?: number
}

interface WindowRow {
  readonly session_id: string
  readonly is_open: number
  readonly active_target_json: string | null
  readonly revision: number
  readonly updated_at: number
}

const sha256Bytes = (bytes: Uint8Array): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const serializeBoundedJson = (value: unknown, maxBytes: number, label: string): string => {
  let encoded: string
  try {
    encoded = JSON.stringify(value)
  } catch {
    throw new ArtifactStoreError("invalid", `${label} must be JSON-serializable`)
  }
  if (encoded === undefined) {
    throw new ArtifactStoreError("invalid", `${label} must be JSON-serializable`)
  }
  const bytes = Buffer.byteLength(encoded, "utf8")
  if (bytes > maxBytes) {
    throw new ArtifactStoreError("limit", `${label} is ${bytes} bytes, over the limit of ${maxBytes} bytes`)
  }
  return encoded
}

const parseJson = <T>(raw: string, fallback: T): T => {
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

const toSummary = (row: ArtifactRow, includeLinked = false): ArtifactSummary => ({
  id: row.id,
  kind: row.kind,
  source: row.source,
  builtinType: row.builtin_type,
  title: row.title,
  description: row.description,
  currentRevision: row.current_revision,
  stateVersion: row.state_version,
  commands: parseJson<ReadonlyArray<ArtifactCommandDeclaration>>(row.commands_json, []),
  networkAllowlist: parseJson<ReadonlyArray<string>>(row.network_allowlist_json, []),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  ...(includeLinked ? { linked: row.linked === 1 } : {}),
})

const toWindowState = (row: WindowRow): SessionWindowState => ({
  sessionId: row.session_id,
  isOpen: row.is_open === 1,
  activeTarget: row.active_target_json === null ? null : parseJson<SessionWindowTarget | null>(row.active_target_json, null),
  revision: row.revision,
  updatedAt: row.updated_at,
})

export interface CreateCustomArtifactInput {
  readonly id?: string
  readonly title: string
  readonly description: string
  readonly sourceCode: string
  readonly bundleBytes: Uint8Array
  readonly initialState: unknown
  readonly commands: ReadonlyArray<ArtifactCommandDeclaration>
  readonly networkAllowlist: ReadonlyArray<string>
  readonly linkSessionId?: string
  readonly maxStateBytes: number
  readonly now: number
}

export interface UpdateArtifactDefinitionInput {
  readonly artifactId: string
  readonly title?: string
  readonly description?: string
  readonly sourceCode?: string
  readonly bundleBytes?: Uint8Array
  readonly commands?: ReadonlyArray<ArtifactCommandDeclaration>
  readonly networkAllowlist?: ReadonlyArray<string>
  readonly now: number
}

export interface UpdateArtifactDefinitionResult {
  readonly artifact: ArtifactSummary
  readonly revisionChanged: boolean
  readonly networkAllowlistChanged: boolean
}

export interface DeleteArtifactResult {
  readonly deleted: boolean
  readonly unlinkedSessionIds: ReadonlyArray<string>
  readonly updatedWindows: ReadonlyArray<SessionWindowState>
}

export interface ArtifactBundleLookup {
  readonly status: "ok"
  readonly bytes: Uint8Array
  readonly mediaType: string
  readonly filename: string
}

/**
 * Persistence boundary for owner-scoped interactive artifacts, immutable compiled
 * revisions, session links, and per-session synced Secondary Window state.
 */
export class ArtifactStore {
  constructor(
    private readonly db: Database,
    private readonly files: FileState,
  ) {}

  private putContent(bytes: Uint8Array, format: string): string {
    const digest = sha256Bytes(bytes)
    this.db
      .query("INSERT INTO contents (sha256, data, format) VALUES (?, ?, ?) ON CONFLICT (sha256) DO NOTHING")
      .run(digest, bytes, format)
    return digest
  }

  private getRow(artifactId: string): ArtifactRow | null {
    return this.db
      .query<ArtifactRow, [string]>(
        `SELECT id, kind, source, builtin_type, title, description, current_revision,
                state_json, state_version, commands_json, network_allowlist_json,
                created_at, updated_at
           FROM artifacts WHERE id = ?`,
      )
      .get(artifactId)
  }

  private assertSessionExists(sessionId: string) {
    const row = this.db.query<{ id: string }, [string]>("SELECT id FROM sessions WHERE id = ?").get(sessionId)
    if (row === null) throw new ArtifactStoreError("not_found", `no session ${sessionId}`)
  }

  createCustom(input: CreateCustomArtifactInput): ArtifactSummary {
    const title = input.title.trim()
    if (title === "") throw new ArtifactStoreError("invalid", "artifact title must not be empty")
    const stateJson = serializeBoundedJson(
      input.initialState === undefined ? {} : input.initialState,
      input.maxStateBytes,
      "artifact state",
    )
    const commandsJson = JSON.stringify(input.commands)
    const allowlistJson = JSON.stringify(input.networkAllowlist)
    const id = input.id ?? `art_${crypto.randomUUID().replace(/-/g, "")}`
    const sourceBytes = Buffer.from(input.sourceCode, "utf8")
    return this.db.transaction(() => {
      if (input.linkSessionId !== undefined) this.assertSessionExists(input.linkSessionId)
      const sourceSha = this.putContent(sourceBytes, "text/typescript")
      const bundleSha = this.putContent(input.bundleBytes, "text/javascript")
      this.db
        .query(
          `INSERT INTO artifacts
            (id, kind, source, builtin_type, title, description, current_revision,
             state_json, state_version, commands_json, network_allowlist_json, created_at, updated_at)
           VALUES (?, 'app', 'custom', NULL, ?, ?, 1, ?, 0, ?, ?, ?, ?)`,
        )
        .run(id, title, input.description, stateJson, commandsJson, allowlistJson, input.now, input.now)
      this.db
        .query(
          `INSERT INTO artifact_revisions
            (artifact_id, revision, source_content_sha256, bundle_content_sha256, entry_format, created_at)
           VALUES (?, 1, ?, ?, 'tsx', ?)`,
        )
        .run(id, sourceSha, bundleSha, input.now)
      if (input.linkSessionId !== undefined) {
        this.db
          .query("INSERT OR IGNORE INTO session_artifacts (session_id, artifact_id, linked_at) VALUES (?, ?, ?)")
          .run(input.linkSessionId, id, input.now)
      }
      const row = this.getRow(id)!
      return toSummary(row)
    })()
  }

  updateDefinition(input: UpdateArtifactDefinitionInput): UpdateArtifactDefinitionResult {
    return this.db.transaction(() => {
      const existing = this.getRow(input.artifactId)
      if (existing === null) throw new ArtifactStoreError("not_found", `no artifact ${input.artifactId}`)
      const nextTitle = input.title === undefined ? existing.title : input.title.trim()
      if (nextTitle === "") throw new ArtifactStoreError("invalid", "artifact title must not be empty")
      const nextDescription = input.description ?? existing.description
      const nextCommandsJson = input.commands === undefined ? existing.commands_json : JSON.stringify(input.commands)
      const nextAllowlistJson =
        input.networkAllowlist === undefined ? existing.network_allowlist_json : JSON.stringify(input.networkAllowlist)
      const networkAllowlistChanged = nextAllowlistJson !== existing.network_allowlist_json
      const hasSourceUpdate = input.sourceCode !== undefined
      if (hasSourceUpdate && input.bundleBytes === undefined) {
        throw new ArtifactStoreError("invalid", "compiled bundle bytes are required when updating source code")
      }
      const nextRevision = hasSourceUpdate ? existing.current_revision + 1 : existing.current_revision
      if (hasSourceUpdate) {
        const sourceSha = this.putContent(Buffer.from(input.sourceCode!, "utf8"), "text/typescript")
        const bundleSha = this.putContent(input.bundleBytes!, "text/javascript")
        this.db
          .query(
            `INSERT INTO artifact_revisions
              (artifact_id, revision, source_content_sha256, bundle_content_sha256, entry_format, created_at)
             VALUES (?, ?, ?, ?, 'tsx', ?)`,
          )
          .run(input.artifactId, nextRevision, sourceSha, bundleSha, input.now)
      }
      this.db
        .query(
          `UPDATE artifacts
              SET title = ?, description = ?, current_revision = ?, commands_json = ?,
                  network_allowlist_json = ?, updated_at = ?
            WHERE id = ?`,
        )
        .run(nextTitle, nextDescription, nextRevision, nextCommandsJson, nextAllowlistJson, input.now, input.artifactId)
      const updated = this.getRow(input.artifactId)!
      return {
        artifact: toSummary(updated),
        revisionChanged: hasSourceUpdate,
        networkAllowlistChanged,
      }
    })()
  }

  get(artifactId: string, options: { readonly includeSource?: boolean } = {}): ArtifactDetail {
    const row = this.getRow(artifactId)
    if (row === null) throw new ArtifactStoreError("not_found", `no artifact ${artifactId}`)
    if (options.includeSource === true) {
      const rev = this.db
        .query<{ data: Uint8Array }, [string, number]>(
          `SELECT c.data FROM artifact_revisions r
             JOIN contents c ON c.sha256 = r.source_content_sha256
            WHERE r.artifact_id = ? AND r.revision = ?`,
        )
        .get(artifactId, row.current_revision)
      const sourceCode = rev === null ? null : Buffer.from(rev.data).toString("utf8")
      return {
        ...toSummary(row),
        state: parseJson<unknown>(row.state_json, {}),
        sourceCode,
      }
    }
    return {
      ...toSummary(row),
      state: parseJson<unknown>(row.state_json, {}),
    }
  }

  list(options: { readonly sessionId?: string; readonly scope?: "session" | "all" } = {}): ReadonlyArray<ArtifactSummary> {
    const scope = options.scope ?? (options.sessionId === undefined ? "all" : "session")
    if (scope === "session") {
      if (options.sessionId === undefined) {
        throw new ArtifactStoreError("invalid", "sessionId is required when scope is session")
      }
      this.assertSessionExists(options.sessionId)
      const rows = this.db
        .query<ArtifactRow, [string]>(
          `SELECT a.id, a.kind, a.source, a.builtin_type, a.title, a.description, a.current_revision,
                  a.state_json, a.state_version, a.commands_json, a.network_allowlist_json,
                  a.created_at, a.updated_at, 1 AS linked
             FROM artifacts a
             JOIN session_artifacts sa ON sa.artifact_id = a.id
            WHERE sa.session_id = ?
            ORDER BY sa.linked_at DESC, a.updated_at DESC, a.id ASC`,
        )
        .all(options.sessionId)
      return rows.map((row) => toSummary(row, true))
    }
    if (options.sessionId !== undefined) {
      this.assertSessionExists(options.sessionId)
      const rows = this.db
        .query<ArtifactRow, [string]>(
          `SELECT a.id, a.kind, a.source, a.builtin_type, a.title, a.description, a.current_revision,
                  a.state_json, a.state_version, a.commands_json, a.network_allowlist_json,
                  a.created_at, a.updated_at,
                  CASE WHEN sa.session_id IS NULL THEN 0 ELSE 1 END AS linked
             FROM artifacts a
             LEFT JOIN session_artifacts sa ON sa.artifact_id = a.id AND sa.session_id = ?
            ORDER BY a.updated_at DESC, a.id ASC`,
        )
        .all(options.sessionId)
      return rows.map((row) => toSummary(row, true))
    }
    const rows = this.db
      .query<ArtifactRow, []>(
        `SELECT id, kind, source, builtin_type, title, description, current_revision,
                state_json, state_version, commands_json, network_allowlist_json,
                created_at, updated_at
           FROM artifacts
          ORDER BY updated_at DESC, id ASC`,
      )
      .all()
    return rows.map((row) => toSummary(row, false))
  }

  link(sessionId: string, artifactId: string, now: number): { readonly artifact: ArtifactSummary; readonly newlyLinked: boolean } {
    return this.db.transaction(() => {
      this.assertSessionExists(sessionId)
      const row = this.getRow(artifactId)
      if (row === null) throw new ArtifactStoreError("not_found", `no artifact ${artifactId}`)
      const result = this.db
        .query("INSERT OR IGNORE INTO session_artifacts (session_id, artifact_id, linked_at) VALUES (?, ?, ?)")
        .run(sessionId, artifactId, now)
      return { artifact: toSummary(row), newlyLinked: result.changes > 0 }
    })()
  }

  unlink(sessionId: string, artifactId: string, now: number): { readonly unlinked: boolean; readonly updatedWindow: SessionWindowState | null } {
    return this.db.transaction(() => {
      this.assertSessionExists(sessionId)
      const result = this.db
        .query("DELETE FROM session_artifacts WHERE session_id = ? AND artifact_id = ?")
        .run(sessionId, artifactId)
      let updatedWindow: SessionWindowState | null = null
      const current = this.db
        .query<WindowRow, [string]>(
          "SELECT session_id, is_open, active_target_json, revision, updated_at FROM session_window_state WHERE session_id = ?",
        )
        .get(sessionId)
      if (current !== null && current.active_target_json !== null) {
        const target = parseJson<SessionWindowTarget | null>(current.active_target_json, null)
        if (target?.kind === "app" && target.artifactId === artifactId) {
          updatedWindow = this.setWindowState(sessionId, current.is_open === 1, null, now)
        }
      }
      return { unlinked: result.changes > 0, updatedWindow }
    })()
  }

  isLinked(sessionId: string, artifactId: string): boolean {
    const row = this.db
      .query<{ ok: number }, [string, string]>(
        "SELECT 1 AS ok FROM session_artifacts WHERE session_id = ? AND artifact_id = ?",
      )
      .get(sessionId, artifactId)
    return row !== null
  }

  linkedSessions(artifactId: string): ReadonlyArray<string> {
    return this.db
      .query<{ session_id: string }, [string]>(
        "SELECT session_id FROM session_artifacts WHERE artifact_id = ? ORDER BY linked_at ASC, session_id ASC",
      )
      .all(artifactId)
      .map((row) => row.session_id)
  }

  updateState(input: {
    readonly artifactId: string
    readonly mode: "replace" | "patch"
    readonly state: unknown
    readonly expectedStateVersion?: number
    readonly maxStateBytes: number
    readonly now: number
  }): { readonly artifactId: string; readonly state: unknown; readonly stateVersion: number; readonly updatedAt: number } {
    return this.db.transaction(() => {
      const existing = this.getRow(input.artifactId)
      if (existing === null) throw new ArtifactStoreError("not_found", `no artifact ${input.artifactId}`)
      if (input.expectedStateVersion !== undefined && existing.state_version !== input.expectedStateVersion) {
        throw new ArtifactStoreError(
          "conflict",
          `artifact ${input.artifactId} is at stateVersion ${existing.state_version}, expected ${input.expectedStateVersion}`,
        )
      }
      let nextState: unknown
      if (input.mode === "replace") {
        nextState = input.state
      } else {
        const current = parseJson<unknown>(existing.state_json, {})
        if (!isPlainObject(current) || !isPlainObject(input.state)) {
          throw new ArtifactStoreError("invalid", "patch mode requires both current state and patch payload to be plain JSON objects")
        }
        nextState = { ...current, ...input.state }
      }
      const nextJson = serializeBoundedJson(nextState, input.maxStateBytes, "artifact state")
      const nextVersion = existing.state_version + 1
      this.db
        .query("UPDATE artifacts SET state_json = ?, state_version = ?, updated_at = ? WHERE id = ?")
        .run(nextJson, nextVersion, input.now, input.artifactId)
      return {
        artifactId: input.artifactId,
        state: JSON.parse(nextJson) as unknown,
        stateVersion: nextVersion,
        updatedAt: input.now,
      }
    })()
  }

  delete(artifactId: string, now: number): DeleteArtifactResult {
    return this.db.transaction(() => {
      const existing = this.getRow(artifactId)
      if (existing === null) {
        return { deleted: false, unlinkedSessionIds: [], updatedWindows: [] }
      }
      const unlinkedSessionIds = this.linkedSessions(artifactId)
      const windowRows = this.db
        .query<WindowRow, []>(
          "SELECT session_id, is_open, active_target_json, revision, updated_at FROM session_window_state WHERE active_target_json IS NOT NULL",
        )
        .all()
      const updatedWindows: Array<SessionWindowState> = []
      for (const row of windowRows) {
        const target = parseJson<SessionWindowTarget | null>(row.active_target_json!, null)
        if (target?.kind === "app" && target.artifactId === artifactId) {
          const nextRevision = row.revision + 1
          this.db
            .query(
              "UPDATE session_window_state SET active_target_json = NULL, revision = ?, updated_at = ? WHERE session_id = ?",
            )
            .run(nextRevision, now, row.session_id)
          updatedWindows.push({
            sessionId: row.session_id,
            isOpen: row.is_open === 1,
            activeTarget: null,
            revision: nextRevision,
            updatedAt: now,
          })
        }
      }
      this.db.query("DELETE FROM artifacts WHERE id = ?").run(artifactId)
      this.files.deleteUnreferencedContents()
      return { deleted: true, unlinkedSessionIds, updatedWindows }
    })()
  }

  windowState(sessionId: string): SessionWindowState {
    this.assertSessionExists(sessionId)
    const row = this.db
      .query<WindowRow, [string]>(
        "SELECT session_id, is_open, active_target_json, revision, updated_at FROM session_window_state WHERE session_id = ?",
      )
      .get(sessionId)
    if (row === null) {
      return { sessionId, isOpen: false, activeTarget: null, revision: 0, updatedAt: 0 }
    }
    return toWindowState(row)
  }

  setWindowState(
    sessionId: string,
    isOpen: boolean,
    activeTarget: SessionWindowTarget | null,
    now: number,
  ): SessionWindowState {
    return this.db.transaction(() => {
      this.assertSessionExists(sessionId)
      const existing = this.db
        .query<WindowRow, [string]>(
          "SELECT session_id, is_open, active_target_json, revision, updated_at FROM session_window_state WHERE session_id = ?",
        )
        .get(sessionId)
      const nextRevision = (existing?.revision ?? 0) + 1
      const targetJson = activeTarget === null ? null : JSON.stringify(activeTarget)
      this.db
        .query(
          `INSERT INTO session_window_state (session_id, is_open, active_target_json, revision, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (session_id) DO UPDATE SET
             is_open = excluded.is_open,
             active_target_json = excluded.active_target_json,
             revision = excluded.revision,
             updated_at = excluded.updated_at`,
        )
        .run(sessionId, isOpen ? 1 : 0, targetJson, nextRevision, now)
      return {
        sessionId,
        isOpen,
        activeTarget,
        revision: nextRevision,
        updatedAt: now,
      }
    })()
  }

  copyForFork(sourceSessionId: string, targetSessionId: string) {
    this.db
      .query(
        `INSERT INTO session_artifacts (session_id, artifact_id, linked_at)
         SELECT ?, artifact_id, linked_at FROM session_artifacts WHERE session_id = ?`,
      )
      .run(targetSessionId, sourceSessionId)
    this.db
      .query(
        `INSERT INTO session_window_state (session_id, is_open, active_target_json, revision, updated_at)
         SELECT ?, is_open, active_target_json, revision, updated_at FROM session_window_state WHERE session_id = ?`,
      )
      .run(targetSessionId, sourceSessionId)
  }

  /** Clears a dangling `document` window target after `session.rewind` removed its backing retained content. */
  clearDanglingDocumentTarget(
    sessionId: string,
    hasDocument: (contentId: string, referenceId: string) => boolean,
    now: number,
  ): SessionWindowState | null {
    const existing = this.db
      .query<WindowRow, [string]>(
        "SELECT session_id, is_open, active_target_json, revision, updated_at FROM session_window_state WHERE session_id = ?",
      )
      .get(sessionId)
    if (existing === null || existing.active_target_json === null) return null
    const target = parseJson<SessionWindowTarget | null>(existing.active_target_json, null)
    if (target?.kind !== "document") return null
    if (hasDocument(target.contentId, target.referenceId)) return null
    return this.setWindowState(sessionId, existing.is_open === 1, null, now)
  }

  bundleBytes(
    artifactId: string,
    revision: number,
  ): ArtifactBundleLookup | { readonly status: "missing"; readonly message: string } {
    if (!Number.isInteger(revision) || revision < 1) {
      return { status: "missing", message: `no artifact revision ${revision}` }
    }
    const row = this.db
      .query<{ data: Uint8Array }, [string, number]>(
        `SELECT c.data FROM artifact_revisions r
           JOIN contents c ON c.sha256 = r.bundle_content_sha256
          WHERE r.artifact_id = ? AND r.revision = ? AND r.bundle_content_sha256 IS NOT NULL`,
      )
      .get(artifactId, revision)
    if (row === null) {
      return { status: "missing", message: `no bundle for artifact ${artifactId} revision ${revision}` }
    }
    return {
      status: "ok",
      bytes: new Uint8Array(row.data),
      mediaType: "text/javascript; charset=utf-8",
      filename: `${artifactId}-r${revision}.js`,
    }
  }
}
