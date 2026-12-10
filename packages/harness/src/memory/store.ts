import type { Database } from "bun:sqlite"
import { memorySeed } from "../context/components.ts"
import { componentIssue } from "../context/seed.ts"
import { sha256 } from "../sessions/files.ts"
import { derive, type Hunk } from "../tools/file/patch.ts"
import type { Applied } from "../tools/file/apply.ts"
import {
  BUILTIN_MEMORY_FILES,
  DEFAULT_MEMORY_LIMITS,
  defaultBuiltinContent,
  isBuiltinMemoryFile,
  memoryFileBody,
  validateMemoryFileContent,
  validateMemoryFileName,
  type MemoryLimits,
} from "./contract.ts"
import type { MemoryViewFile } from "./views.ts"

export type MemoryActorKind = "seed" | "agent" | "coherence"
export type MemoryOp = "seed" | "create" | "update" | "delete"

export interface SharedMemoryFile {
  readonly name: string
  readonly description: string
  readonly content: string
  readonly contentSha256: string
  readonly revision: number
  readonly updatedAt: number
  readonly updatedBySessionId: string | null
  readonly updatedByKind: MemoryActorKind
}

export interface SharedMemoryState {
  readonly headRevision: number
  readonly lastVerifiedRevision: number
  readonly lastVerifiedAt: number | null
}

export interface SharedMemoryRevision {
  readonly revision: number
  readonly name: string
  readonly op: MemoryOp
  readonly prevSha256: string | null
  readonly nextSha256: string | null
  readonly prevContent: string | null
  readonly nextContent: string | null
  readonly sessionId: string | null
  readonly windowId: number | null
  readonly actorKind: MemoryActorKind
  readonly createdAt: number
}

export interface SharedMemorySeedSnapshot {
  readonly headRevision: number
  readonly userBody: string
  readonly memoryBody: string
  readonly customFiles: ReadonlyArray<{ readonly name: string; readonly description: string }>
}

export type MemoryPatchActor =
  | { readonly kind: "agent"; readonly sessionId: string; readonly windowPosition: number }
  | { readonly kind: "coherence"; readonly baseShas: Map<string, string | null> }

export interface MemoryPatchHunk {
  readonly hunk: Hunk
  readonly name: string
  readonly moveName?: string
}

export type ApplyMemoryPatchResult =
  | {
      readonly ok: true
      readonly applied: ReadonlyArray<Applied>
      readonly changed: boolean
      readonly headRevision: number
      readonly viewFiles: ReadonlyArray<MemoryViewFile>
    }
  | { readonly ok: false; readonly message: string }

interface FileRow {
  name: string
  description: string
  content_sha256: string
  revision: number
  updated_at: number
  updated_by_session_id: string | null
  updated_by_kind: MemoryActorKind
  data: Uint8Array
}

const toSharedFile = (row: FileRow): SharedMemoryFile => ({
  name: row.name,
  description: row.description,
  content: Buffer.from(row.data).toString("utf8"),
  contentSha256: row.content_sha256,
  revision: row.revision,
  updatedAt: row.updated_at,
  updatedBySessionId: row.updated_by_session_id,
  updatedByKind: row.updated_by_kind,
})

export interface MemorySeedFilter {
  readonly includeBody: (name: string) => boolean
  readonly includeCatalog: (name: string) => boolean
}

/** Builds the frozen `# Memory` seed snapshot from a list of canonical files. */
export const buildMemorySeedSnapshot = (
  files: ReadonlyArray<SharedMemoryFile>,
  headRevision: number,
  filter?: MemorySeedFilter,
): SharedMemorySeedSnapshot => {
  const byName = new Map(files.map((file) => [file.name, file]))
  const user = byName.get("user.md")
  const memory = byName.get("memory.md")
  const customFiles = files
    .filter((file) => !isBuiltinMemoryFile(file.name) && (filter === undefined || filter.includeCatalog(file.name)))
    .map((file) => ({ name: file.name, description: file.description }))
  return {
    headRevision,
    userBody: user === undefined || (filter !== undefined && !filter.includeBody("user.md")) ? "" : memoryFileBody(user.content),
    memoryBody:
      memory === undefined || (filter !== undefined && !filter.includeBody("memory.md")) ? "" : memoryFileBody(memory.content),
    customFiles,
  }
}

/**
 * Canonical cross-session shared memory stored in `ashe-agent.db` and backed by
 * content-addressed `contents`. Every mutation runs atomically inside
 * `BEGIN IMMEDIATE` with compare-and-swap checking against the caller's view
 * baseline and uniform validation of filenames, YAML frontmatter, built-ins,
 * per-file character limits, and total file count.
 */
export class SharedMemoryStore {
  readonly limits: MemoryLimits

  constructor(
    readonly db: Database,
    limits: Partial<MemoryLimits> = {},
    private readonly now: () => number = () => Date.now(),
  ) {
    this.limits = {
      maxFileChars: limits.maxFileChars ?? DEFAULT_MEMORY_LIMITS.maxFileChars,
      maxFiles: limits.maxFiles ?? DEFAULT_MEMORY_LIMITS.maxFiles,
    }
  }

  private putContent(text: string): string {
    const bytes = Buffer.from(text, "utf8")
    const digest = sha256(bytes)
    this.db
      .query("INSERT INTO contents (sha256, data, format) VALUES (?, ?, 'text/plain') ON CONFLICT (sha256) DO NOTHING")
      .run(digest, bytes)
    return digest
  }

  private readState(): SharedMemoryState {
    const row = this.db
      .query<{ head_revision: number; last_verified_revision: number; last_verified_at: number | null }, []>(
        "SELECT head_revision, last_verified_revision, last_verified_at FROM shared_memory_state WHERE id = 1",
      )
      .get()!
    return {
      headRevision: row.head_revision,
      lastVerifiedRevision: row.last_verified_revision,
      lastVerifiedAt: row.last_verified_at,
    }
  }

  private readAllFiles(): ReadonlyArray<SharedMemoryFile> {
    return this.db
      .query<FileRow, []>(
        `SELECT f.name, f.description, f.content_sha256, f.revision, f.updated_at,
                f.updated_by_session_id, f.updated_by_kind, c.data
           FROM shared_memory_files f
           JOIN contents c ON c.sha256 = f.content_sha256
          ORDER BY f.name`,
      )
      .all()
      .map(toSharedFile)
  }

  private readFile(name: string): SharedMemoryFile | null {
    const row = this.db
      .query<FileRow, [string]>(
        `SELECT f.name, f.description, f.content_sha256, f.revision, f.updated_at,
                f.updated_by_session_id, f.updated_by_kind, c.data
           FROM shared_memory_files f
           JOIN contents c ON c.sha256 = f.content_sha256
          WHERE f.name = ?`,
      )
      .get(name)
    return row === null ? null : toSharedFile(row)
  }

  private readSessionViewFiles(sessionId: string): ReadonlyArray<MemoryViewFile> {
    return this.db
      .query<{ name: string; data: Uint8Array }, [string]>(
        `SELECT v.name, c.data
           FROM session_memory_views v
           JOIN contents c ON c.sha256 = v.base_sha256
          WHERE v.session_id = ? AND v.base_sha256 IS NOT NULL
          ORDER BY v.name`,
      )
      .all(sessionId)
      .map((row) => ({ name: row.name, data: row.data }))
  }

  /**
   * Auto-seeds built-in `user.md` and `memory.md` if absent. Preserves a clean
   * verification cursor when `last_verified_revision` equaled `head_revision`.
   */
  seedBuiltins(): void {
    this.db
      .transaction(() => {
        const state = this.readState()
        const wasClean = state.lastVerifiedRevision === state.headRevision
        let head = state.headRevision
        const at = this.now()
        for (const name of BUILTIN_MEMORY_FILES) {
          const existing = this.db.query<{ name: string }, [string]>("SELECT name FROM shared_memory_files WHERE name = ?").get(name)
          if (existing !== null) continue
          const content = defaultBuiltinContent(name)
          const checked = validateMemoryFileContent(name, content, this.limits.maxFileChars)
          if (!checked.ok) throw new Error(checked.error)
          const digest = this.putContent(content)
          head += 1
          this.db
            .query(
              `INSERT INTO shared_memory_files
                (name, description, content_sha256, revision, updated_at, updated_by_session_id, updated_by_kind)
               VALUES (?, ?, ?, ?, ?, NULL, 'seed')`,
            )
            .run(name, checked.description, digest, head, at)
          this.db
            .query(
              `INSERT INTO shared_memory_revisions
                (revision, name, op, prev_sha256, next_sha256, session_id, window_id, actor_kind, created_at)
               VALUES (?, ?, 'seed', NULL, ?, NULL, NULL, 'seed', ?)`,
            )
            .run(head, name, digest, at)
        }
        if (head !== state.headRevision) {
          this.db
            .query("UPDATE shared_memory_state SET head_revision = ?, last_verified_revision = ? WHERE id = 1")
            .run(head, wasClean ? head : state.lastVerifiedRevision)
        }
      })
      .immediate()
  }

  state(): SharedMemoryState {
    return this.readState()
  }

  listFiles(): ReadonlyArray<SharedMemoryFile> {
    return this.readAllFiles()
  }

  listNames(): ReadonlyArray<string> {
    return this.db
      .query<{ name: string }, []>("SELECT name FROM shared_memory_files ORDER BY name")
      .all()
      .map((row) => row.name)
  }

  getFile(name: string): SharedMemoryFile | null {
    return this.readFile(name)
  }

  /** Reads a consistent canonical snapshot for seed rendering without mutating any session view. */
  readSnapshot(): { readonly files: ReadonlyArray<SharedMemoryFile>; readonly headRevision: number } {
    return this.db
      .transaction(() => {
        const files = this.readAllFiles()
        const headRevision = this.readState().headRevision
        return { files, headRevision }
      })
      .immediate()
  }

  /** Records `files` as `sessionId`'s view baseline inside a transaction the caller already holds. */
  recordSessionView(sessionId: string, files: ReadonlyArray<Pick<SharedMemoryFile, "name" | "contentSha256">>, headRevision: number): void {
    this.db.query("DELETE FROM session_memory_views WHERE session_id = ?").run(sessionId)
    const insert = this.db.query(
      "INSERT INTO session_memory_views (session_id, name, base_sha256, base_revision) VALUES (?, ?, ?, ?)",
    )
    for (const file of files) insert.run(sessionId, file.name, file.contentSha256, headRevision)
  }

  /** Resets `sessionId`'s view baseline to current `HEAD` and returns the files to materialize. */
  snapshotForSession(sessionId: string): { readonly viewFiles: ReadonlyArray<MemoryViewFile> } {
    return this.db
      .transaction(() => {
        const files = this.readAllFiles()
        const headRevision = this.readState().headRevision
        this.recordSessionView(sessionId, files, headRevision)
        return {
          viewFiles: files.map((file) => ({ name: file.name, data: Buffer.from(file.content, "utf8") })),
        }
      })
      .immediate()
  }

  /** Whether `sessionId` already has any `session_memory_views` rows. */
  hasSessionView(sessionId: string): boolean {
    return (
      this.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM session_memory_views WHERE session_id = ?").get(sessionId)!.n > 0
    )
  }

  /** Returns the files currently in `sessionId`'s view baseline for view materialization. */
  sessionViewFiles(sessionId: string): ReadonlyArray<MemoryViewFile> {
    return this.readSessionViewFiles(sessionId)
  }

  /**
   * Reads `sourceSessionId`'s `session_memory_views` baseline rows and view
   * files (or current `HEAD` when `sourceSessionId` has none) in one consistent
   * read snapshot so a fork can materialize files before committing SQLite.
   */
  readSessionViewBaseline(sourceSessionId: string): {
    readonly rows: ReadonlyArray<{ readonly name: string; readonly baseSha256: string | null; readonly baseRevision: number }>
    readonly viewFiles: ReadonlyArray<MemoryViewFile>
  } {
    return this.db
      .transaction(() => {
        const existing = this.db
          .query<{ name: string; base_sha256: string | null; base_revision: number; data: Uint8Array | null }, [string]>(
            `SELECT v.name, v.base_sha256, v.base_revision, c.data
               FROM session_memory_views v
               LEFT JOIN contents c ON c.sha256 = v.base_sha256
              WHERE v.session_id = ?
              ORDER BY v.name`,
          )
          .all(sourceSessionId)
        if (existing.length > 0) {
          return {
            rows: existing.map((row) => ({
              name: row.name,
              baseSha256: row.base_sha256,
              baseRevision: row.base_revision,
            })),
            viewFiles: existing.flatMap((row) => (row.data === null ? [] : [{ name: row.name, data: row.data }])),
          }
        }
        const files = this.readAllFiles()
        const headRevision = this.readState().headRevision
        return {
          rows: files.map((file) => ({
            name: file.name,
            baseSha256: file.contentSha256,
            baseRevision: headRevision,
          })),
          viewFiles: files.map((file) => ({ name: file.name, data: Buffer.from(file.content, "utf8") })),
        }
      })
      .immediate()
  }

  /** Records pre-captured `session_memory_views` baseline rows inside the caller's transaction. */
  recordSessionViewRows(
    targetSessionId: string,
    rows: ReadonlyArray<{ readonly name: string; readonly baseSha256: string | null; readonly baseRevision: number }>,
  ): void {
    this.db.query("DELETE FROM session_memory_views WHERE session_id = ?").run(targetSessionId)
    const insert = this.db.query(
      "INSERT INTO session_memory_views (session_id, name, base_sha256, base_revision) VALUES (?, ?, ?, ?)",
    )
    for (const row of rows) insert.run(targetSessionId, row.name, row.baseSha256, row.baseRevision)
  }

  /**
   * Refreshes `sessionId`'s baseline for `name` to current `HEAD` and returns
   * the latest file content plus the updated session view file list.
   */
  readAndRefreshFile(
    sessionId: string,
    name: string,
  ): { readonly exists: boolean; readonly content: string | null; readonly viewFiles: ReadonlyArray<MemoryViewFile> } {
    return this.db
      .transaction(() => {
        const headRevision = this.readState().headRevision
        const file = this.readFile(name)
        if (file === null) {
          this.db.query("DELETE FROM session_memory_views WHERE session_id = ? AND name = ?").run(sessionId, name)
        } else {
          this.db
            .query(
              `INSERT INTO session_memory_views (session_id, name, base_sha256, base_revision)
               VALUES (?, ?, ?, ?)
               ON CONFLICT (session_id, name) DO UPDATE
                 SET base_sha256 = excluded.base_sha256,
                     base_revision = excluded.base_revision`,
            )
            .run(sessionId, name, file.contentSha256, headRevision)
        }
        return {
          exists: file !== null,
          content: file?.content ?? null,
          viewFiles: this.readSessionViewFiles(sessionId),
        }
      })
      .immediate()
  }

  /**
   * Applies a validated batch of `memory/` hunks atomically inside
   * `BEGIN IMMEDIATE` with per-file CAS against the actor's baseline, uniform
   * file-contract validation, revision logging, view refresh, and dirty-window
   * marking.
   */
  applyPatch(hunks: ReadonlyArray<MemoryPatchHunk>, actor: MemoryPatchActor): ApplyMemoryPatchResult {
    return this.db
      .transaction((): ApplyMemoryPatchResult => {
        const touched: Array<string> = []
        const touch = (name: string) => {
          if (!touched.includes(name)) touched.push(name)
        }
        for (const item of hunks) {
          const nameProblem = validateMemoryFileName(item.name)
          if (nameProblem !== null) return { ok: false, message: nameProblem }
          touch(item.name)
          if (item.hunk.type === "delete" && isBuiltinMemoryFile(item.name)) {
            return { ok: false, message: `Built-in memory file \`memory/${item.name}\` cannot be deleted.` }
          }
          if (item.moveName !== undefined) {
            const moveProblem = validateMemoryFileName(item.moveName)
            if (moveProblem !== null) return { ok: false, message: moveProblem }
            if (item.moveName !== item.name && isBuiltinMemoryFile(item.name)) {
              return { ok: false, message: `Built-in memory file \`memory/${item.name}\` cannot be deleted.` }
            }
            touch(item.moveName)
          }
        }

        const canonical = new Map(this.readAllFiles().map((file) => [file.name, file]))
        const expectedSha = (name: string): string | null => {
          if (actor.kind === "coherence") return actor.baseShas.get(name) ?? null
          const row = this.db
            .query<{ base_sha256: string | null }, [string, string]>(
              "SELECT base_sha256 FROM session_memory_views WHERE session_id = ? AND name = ?",
            )
            .get(actor.sessionId, name)
          return row?.base_sha256 ?? null
        }

        for (const name of touched) {
          const expected = expectedSha(name)
          const actual = canonical.get(name)?.contentSha256 ?? null
          if (expected !== actual) {
            return {
              ok: false,
              message: `Conflict patching \`memory/${name}\`: it was modified concurrently since this session last read it. Call \`file_read\` on \`memory/${name}\` to refresh your view, then reapply your patch.`,
            }
          }
        }

        const working = new Map<string, string>()
        for (const [name, file] of canonical) working.set(name, file.content)
        const applied: Array<Applied> = []
        for (const item of hunks) {
          const { hunk, name, moveName } = item
          try {
            if (hunk.type === "delete") {
              if (!working.has(name)) {
                return { ok: false, message: `The patch failed: Failed to delete memory/${name}: file does not exist` }
              }
              if (isBuiltinMemoryFile(name)) {
                return { ok: false, message: `Built-in memory file \`memory/${name}\` cannot be deleted.` }
              }
              working.delete(name)
              applied.push({ kind: "D", path: hunk.path })
            } else if (hunk.type === "add") {
              const normalized = hunk.contents === "" || hunk.contents.endsWith("\n") ? hunk.contents : `${hunk.contents}\n`
              working.set(name, normalized)
              applied.push({ kind: "A", path: hunk.path })
            } else {
              const current = working.get(name)
              if (current === undefined) {
                return { ok: false, message: `The patch failed: Failed to read file to update memory/${name}: file does not exist` }
              }
              const next = derive(hunk.path, hunk.chunks, current)
              if (moveName !== undefined && moveName !== name) {
                if (isBuiltinMemoryFile(name)) {
                  return { ok: false, message: `Built-in memory file \`memory/${name}\` cannot be deleted.` }
                }
                working.set(moveName, next)
                working.delete(name)
                applied.push({ kind: "M", path: hunk.movePath! })
              } else {
                working.set(name, next)
                applied.push({ kind: "M", path: hunk.path })
              }
            }
          } catch (error) {
            return { ok: false, message: `The patch failed: ${error instanceof Error ? error.message : String(error)}` }
          }
        }

        for (const builtin of BUILTIN_MEMORY_FILES) {
          if (!working.has(builtin)) {
            return { ok: false, message: `Built-in memory file \`memory/${builtin}\` cannot be deleted.` }
          }
        }
        if (working.size > this.limits.maxFiles) {
          return {
            ok: false,
            message: `Shared memory would hold ${working.size} files; at most ${this.limits.maxFiles} are allowed.`,
          }
        }

        const validatedDescriptions = new Map<string, string>()
        for (const name of touched) {
          const nextContent = working.get(name)
          if (nextContent === undefined) continue
          const checked = validateMemoryFileContent(name, nextContent, this.limits.maxFileChars)
          if (!checked.ok) return { ok: false, message: checked.error }
          validatedDescriptions.set(name, checked.description)
        }

        const state = this.readState()
        const candidateFiles: Array<SharedMemoryFile> = [...working.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([name, content]) => {
            const existing = canonical.get(name)
            return {
              name,
              description: validatedDescriptions.get(name) ?? existing?.description ?? "",
              content,
              contentSha256: existing?.contentSha256 ?? "",
              revision: state.headRevision + 1,
              updatedAt: existing?.updatedAt ?? 0,
              updatedBySessionId: existing?.updatedBySessionId ?? null,
              updatedByKind: existing?.updatedByKind ?? "agent",
            }
          })
        const candidateSeed = memorySeed(buildMemorySeedSnapshot(candidateFiles, state.headRevision + 1))
        const allowanceIssue = candidateSeed === null ? null : componentIssue(candidateSeed)
        if (allowanceIssue !== null) {
          return {
            ok: false,
            message: `Shared memory would render to ${allowanceIssue.tokens} estimated tokens in the \`# Memory\` window seed, over its ${allowanceIssue.allowance}-token allowance. Shorten \`memory/user.md\`, \`memory/memory.md\`, or custom file descriptions, or move detail out of built-in files into custom \`memory/<domain>.md\` files.`,
          }
        }
        let head = state.headRevision
        let changed = false
        const at = this.now()
        const sessionId = actor.kind === "agent" ? actor.sessionId : null
        const windowId = actor.kind === "agent" ? actor.windowPosition : null

        for (const name of touched) {
          const prev = canonical.get(name) ?? null
          const nextContent = working.get(name) ?? null
          if (prev !== null && nextContent !== null && prev.content === nextContent) continue
          if (prev === null && nextContent === null) continue
          changed = true
          head += 1
          const op: MemoryOp = prev === null ? "create" : nextContent === null ? "delete" : "update"
          const prevSha = prev?.contentSha256 ?? null
          const nextSha = nextContent === null ? null : this.putContent(nextContent)
          if (nextContent !== null && nextSha !== null) {
            const description = validatedDescriptions.get(name)!
            this.db
              .query(
                `INSERT INTO shared_memory_files
                  (name, description, content_sha256, revision, updated_at, updated_by_session_id, updated_by_kind)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT (name) DO UPDATE
                   SET description = excluded.description,
                       content_sha256 = excluded.content_sha256,
                       revision = excluded.revision,
                       updated_at = excluded.updated_at,
                       updated_by_session_id = excluded.updated_by_session_id,
                       updated_by_kind = excluded.updated_by_kind`,
              )
              .run(name, description, nextSha, head, at, sessionId, actor.kind)
            if (actor.kind === "agent") {
              this.db
                .query(
                  `INSERT INTO session_memory_views (session_id, name, base_sha256, base_revision)
                   VALUES (?, ?, ?, ?)
                   ON CONFLICT (session_id, name) DO UPDATE
                     SET base_sha256 = excluded.base_sha256,
                         base_revision = excluded.base_revision`,
                )
                .run(actor.sessionId, name, nextSha, head)
            } else {
              actor.baseShas.set(name, nextSha)
            }
          } else {
            this.db.query("DELETE FROM shared_memory_files WHERE name = ?").run(name)
            if (actor.kind === "agent") {
              this.db.query("DELETE FROM session_memory_views WHERE session_id = ? AND name = ?").run(actor.sessionId, name)
            } else {
              actor.baseShas.delete(name)
            }
          }
          this.db
            .query(
              `INSERT INTO shared_memory_revisions
                (revision, name, op, prev_sha256, next_sha256, session_id, window_id, actor_kind, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(head, name, op, prevSha, nextSha, sessionId, windowId, actor.kind, at)
        }

        if (changed) {
          this.db.query("UPDATE shared_memory_state SET head_revision = ? WHERE id = 1").run(head)
          if (actor.kind === "agent") {
            this.db
              .query("UPDATE checkpoint_windows SET memory_dirty = 1 WHERE session_id = ? AND position = ?")
              .run(actor.sessionId, actor.windowPosition)
          }
        }

        const viewFiles = actor.kind === "agent" ? this.readSessionViewFiles(actor.sessionId) : []
        return { ok: true, applied, changed, headRevision: head, viewFiles }
      })
      .immediate()
  }

  /** Ordered revisions strictly after `afterRevision`, with their previous and next text content. */
  revisionsSince(afterRevision: number): ReadonlyArray<SharedMemoryRevision> {
    return this.db
      .query<
        {
          revision: number
          name: string
          op: MemoryOp
          prev_sha256: string | null
          next_sha256: string | null
          prev_data: Uint8Array | null
          next_data: Uint8Array | null
          session_id: string | null
          window_id: number | null
          actor_kind: MemoryActorKind
          created_at: number
        },
        [number]
      >(
        `SELECT r.revision, r.name, r.op, r.prev_sha256, r.next_sha256,
                pc.data AS prev_data, nc.data AS next_data,
                r.session_id, r.window_id, r.actor_kind, r.created_at
           FROM shared_memory_revisions r
           LEFT JOIN contents pc ON pc.sha256 = r.prev_sha256
           LEFT JOIN contents nc ON nc.sha256 = r.next_sha256
          WHERE r.revision > ?
          ORDER BY r.revision ASC`,
      )
      .all(afterRevision)
      .map((row) => ({
        revision: row.revision,
        name: row.name,
        op: row.op,
        prevSha256: row.prev_sha256,
        nextSha256: row.next_sha256,
        prevContent: row.prev_data === null ? null : Buffer.from(row.prev_data).toString("utf8"),
        nextContent: row.next_data === null ? null : Buffer.from(row.next_data).toString("utf8"),
        sessionId: row.session_id,
        windowId: row.window_id,
        actorKind: row.actor_kind,
        createdAt: row.created_at,
      }))
  }

  /** Atomically reads current files and unverified revisions for a coherence run. */
  beginCoherenceSnapshot(): {
    readonly headRevision: number
    readonly lastVerifiedRevision: number
    readonly files: ReadonlyArray<SharedMemoryFile>
    readonly revisions: ReadonlyArray<SharedMemoryRevision>
  } {
    return this.db
      .transaction(() => {
        const state = this.readState()
        if (state.headRevision <= state.lastVerifiedRevision) {
          return {
            headRevision: state.headRevision,
            lastVerifiedRevision: state.lastVerifiedRevision,
            files: [],
            revisions: [],
          }
        }
        return {
          headRevision: state.headRevision,
          lastVerifiedRevision: state.lastVerifiedRevision,
          files: this.readAllFiles(),
          revisions: this.revisionsSince(state.lastVerifiedRevision),
        }
      })
      .immediate()
  }

  /**
   * Advances `last_verified_revision` after a clean coherence run that started
   * at `startHeadRevision`. Includes all coherence revisions applied during the
   * run while stopping before any concurrent non-coherence revision so no live
   * edit is ever skipped.
   */
  markVerifiedAfterRun(startHeadRevision: number): number {
    return this.db
      .transaction(() => {
        const state = this.readState()
        const concurrent = this.db
          .query<{ rev: number | null }, [number]>(
            "SELECT MIN(revision) AS rev FROM shared_memory_revisions WHERE revision > ? AND actor_kind != 'coherence'",
          )
          .get(startHeadRevision)!.rev
        const verifiedThrough = concurrent === null ? state.headRevision : concurrent - 1
        const next = Math.max(state.lastVerifiedRevision, verifiedThrough)
        this.db
          .query("UPDATE shared_memory_state SET last_verified_revision = ?, last_verified_at = ? WHERE id = 1")
          .run(next, this.now())
        return next
      })
      .immediate()
  }

  /** Whether checkpoint window `windowPosition` of `sessionId` patched shared memory. */
  isWindowDirty(sessionId: string, windowPosition: number): boolean {
    const row = this.db
      .query<{ memory_dirty: number }, [string, number]>(
        "SELECT memory_dirty FROM checkpoint_windows WHERE session_id = ? AND position = ?",
      )
      .get(sessionId, windowPosition)
    return row?.memory_dirty === 1
  }
}
