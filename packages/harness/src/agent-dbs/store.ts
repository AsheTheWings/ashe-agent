import { Database, type SQLQueryBindings } from "bun:sqlite"
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  unlinkSync,
  type Stats,
} from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { endSpan, recordDuration, startSpan } from "../telemetry/signals.ts"
import { AgentDbError, isValidAgentDbName, validateAgentDbName, validateAgentSql } from "./sql.ts"

export type AgentDbParams =
  | ReadonlyArray<SQLQueryBindings>
  | Readonly<Record<string, SQLQueryBindings>>

export interface AgentDbStatement {
  readonly sql: string
  readonly params?: AgentDbParams
}

export interface AgentDbSummary {
  readonly name: string
  readonly bytes: number
  readonly tableCount: number
  readonly updatedAt: number
}

export interface AgentDbColumnSchema {
  readonly name: string
  readonly type: string
  readonly notNull: boolean
  readonly defaultValue: string | null
  readonly primaryKey: number
}

export interface AgentDbIndexSchema {
  readonly name: string
  readonly unique: boolean
  readonly origin: string
  readonly columns: ReadonlyArray<string>
}

export interface AgentDbForeignKeySchema {
  readonly id: number
  readonly table: string
  readonly from: string
  readonly to: string | null
  readonly onUpdate: string
  readonly onDelete: string
}

export interface AgentDbTableSchema {
  readonly name: string
  readonly sql: string | null
  readonly columns: ReadonlyArray<AgentDbColumnSchema>
  readonly indexes: ReadonlyArray<AgentDbIndexSchema>
  readonly foreignKeys: ReadonlyArray<AgentDbForeignKeySchema>
}

export interface AgentDbViewSchema {
  readonly name: string
  readonly sql: string | null
}

export interface AgentDbSchemaResult {
  readonly name: string
  readonly tables: ReadonlyArray<AgentDbTableSchema>
  readonly views: ReadonlyArray<AgentDbViewSchema>
}

export interface AgentDbQueryResult {
  readonly name: string
  readonly columns: ReadonlyArray<string>
  readonly rows: ReadonlyArray<Readonly<Record<string, unknown>>>
  readonly truncated: boolean
}

export interface AgentDbStatementOutcome {
  readonly changes: number
  readonly lastInsertRowid: number | string
}

export interface AgentDbExecuteResult {
  readonly name: string
  readonly created: boolean
  readonly results: ReadonlyArray<AgentDbStatementOutcome>
}

export interface AgentDbDeleteResult {
  readonly name: string
  readonly deleted: true
}

export interface AgentDbStoreOptions {
  /** Directory holding named agent SQLite files (`<state-dir>/agent-dbs`). */
  readonly dir: string
  readonly maxDatabases?: number
  readonly maxBytesPerDb?: number
  readonly maxQueryRows?: number
  readonly maxResultBytes?: number
  readonly busyTimeoutMs?: number
}

export interface DumpAgentDbsResult {
  readonly dumped: ReadonlyArray<string>
  readonly pruned: ReadonlyArray<string>
}

const DEFAULT_MAX_DATABASES = 16
const DEFAULT_MAX_BYTES_PER_DB = 32 * 1024 * 1024
const DEFAULT_MAX_QUERY_ROWS = 500
const DEFAULT_MAX_RESULT_BYTES = 128 * 1024
const DEFAULT_BUSY_TIMEOUT_MS = 5_000
const MIN_DB_BYTES = 4096

const quoteIdent = (ident: string): string => `"${ident.replace(/"/g, '""')}"`

const lstatOrNull = (path: string): Stats | null => {
  try {
    return lstatSync(path)
  } catch (error) {
    if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return null
    }
    throw error
  }
}

const assertSafeDir = (dir: string, createIfMissing: boolean): boolean => {
  const existing = lstatOrNull(dir)
  if (existing === null) {
    if (!createIfMissing) return false
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
    const created = lstatOrNull(dir)
    if (created === null || created.isSymbolicLink() || !created.isDirectory()) {
      throw new AgentDbError("agent_db_invalid_name", "agent-dbs directory is not a regular directory")
    }
    return true
  }
  if (existing.isSymbolicLink() || !existing.isDirectory()) {
    throw new AgentDbError("agent_db_invalid_name", "agent-dbs path must be a regular directory, not a symlink or file")
  }
  return true
}

const assertSafeRegularOrAbsent = (path: string, label: string): Stats | null => {
  const stat = lstatOrNull(path)
  if (stat === null) return null
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new AgentDbError("agent_db_invalid_name", `${label} must be a regular non-symlink file`)
  }
  return stat
}

const normalizeCell = (value: unknown): unknown => {
  if (value === null || value === undefined) return null
  if (typeof value === "bigint") {
    const num = Number(value)
    return Number.isSafeInteger(num) ? num : value.toString()
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString("base64")
  }
  return value
}

const normalizeRow = (row: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row)) {
    out[key] = normalizeCell(value)
  }
  return out
}

const normalizeRowid = (value: number | bigint): number | string => {
  if (typeof value === "bigint") {
    const num = Number(value)
    return Number.isSafeInteger(num) ? num : value.toString()
  }
  return value
}

const isSqliteFullError = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false
  const code = "code" in error ? String((error as { code?: unknown }).code ?? "") : ""
  const msg = error.message.toLowerCase()
  return (
    code === "SQLITE_FULL" ||
    msg.includes("database or disk is full") ||
    msg.includes("sqlite_full")
  )
}

const mapSqliteError = (error: unknown): AgentDbError => {
  if (error instanceof AgentDbError) return error
  if (isSqliteFullError(error)) {
    return new AgentDbError(
      "agent_db_limit_exceeded",
      "database write exceeded the per-database size limit",
      { cause: error },
    )
  }
  return new AgentDbError(
    "agent_db_sql_failed",
    error instanceof Error ? error.message : String(error),
    { cause: error },
  )
}

const bindArgs = (params: AgentDbParams | undefined): ReadonlyArray<unknown> => {
  if (params === undefined) return []
  if (Array.isArray(params)) return params
  return [params]
}

const removeSafeFile = (path: string): void => {
  const stat = lstatOrNull(path)
  if (stat === null) return
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new AgentDbError("agent_db_invalid_name", `${basename(path)} must be a regular non-symlink file`)
  }
  unlinkSync(path)
}

const parseSidecarOrDbName = (
  entryName: string,
): { readonly kind: "db"; readonly name: string } | { readonly kind: "sidecar"; readonly name: string } | null => {
  if (entryName.endsWith(".db")) {
    const stem = entryName.slice(0, -3)
    return isValidAgentDbName(stem) ? { kind: "db", name: stem } : null
  }
  if (entryName.endsWith(".db-wal") || entryName.endsWith(".db-shm")) {
    const stem = entryName.slice(0, -7)
    return isValidAgentDbName(stem) ? { kind: "sidecar", name: stem } : null
  }
  return null
}

/**
 * Shared internal store for owner-scoped agent SQLite databases under `<state-dir>/agent-dbs/<name>.db`.
 * Used by both `db_*` direct-only tools and harness-owned built-in apps.
 */
export class AgentDbStore {
  readonly dir: string
  readonly maxDatabases: number
  readonly maxBytesPerDb: number
  readonly maxQueryRows: number
  readonly maxResultBytes: number
  readonly busyTimeoutMs: number

  constructor(options: AgentDbStoreOptions) {
    this.dir = resolve(options.dir)
    this.maxDatabases = Math.max(1, options.maxDatabases ?? DEFAULT_MAX_DATABASES)
    this.maxBytesPerDb = Math.max(MIN_DB_BYTES, options.maxBytesPerDb ?? DEFAULT_MAX_BYTES_PER_DB)
    this.maxQueryRows = Math.max(1, options.maxQueryRows ?? DEFAULT_MAX_QUERY_ROWS)
    this.maxResultBytes = Math.max(1, options.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES)
    this.busyTimeoutMs = Math.max(1, options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS)
  }

  private resolveSafePath(name: string): { readonly name: string; readonly path: string } {
    const valid = validateAgentDbName(name)
    const dbPath = join(this.dir, `${valid}.db`)
    if (dirname(dbPath) !== this.dir || basename(dbPath) !== `${valid}.db`) {
      throw new AgentDbError("agent_db_invalid_name", "database path escapes agent-dbs directory")
    }
    return { name: valid, path: dbPath }
  }

  private openReadonly(dbPath: string): Database {
    const db = new Database(dbPath, { readonly: true, strict: true })
    try {
      db.run(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`)
      db.run("PRAGMA query_only = ON")
      return db
    } catch (error) {
      db.close()
      throw mapSqliteError(error)
    }
  }

  private openReadWrite(dbPath: string): Database {
    const db = new Database(dbPath, { create: true, readwrite: true, strict: true })
    try {
      chmodSync(dbPath, 0o600)
      db.run(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`)
      const journal = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL").get()
      if (journal?.journal_mode?.toLowerCase() !== "wal") {
        throw new AgentDbError("agent_db_sql_failed", "SQLite could not enable WAL journal mode")
      }
      db.run("PRAGMA foreign_keys = ON")
      const pageRow = db.query<{ page_size: number }, []>("PRAGMA page_size").get()
      const pageSize = typeof pageRow?.page_size === "number" && pageRow.page_size > 0 ? pageRow.page_size : 4096
      const maxPageCount = Math.max(1, Math.floor(this.maxBytesPerDb / pageSize))
      db.run(`PRAGMA max_page_count = ${maxPageCount}`)
      for (const suffix of ["-wal", "-shm"]) {
        const sidecar = lstatOrNull(`${dbPath}${suffix}`)
        if (sidecar !== null && !sidecar.isSymbolicLink() && sidecar.isFile()) {
          chmodSync(`${dbPath}${suffix}`, 0o600)
        }
      }
      return db
    } catch (error) {
      db.close()
      throw mapSqliteError(error)
    }
  }

  private trace<T>(
    operation: "list" | "schema" | "query" | "execute" | "delete",
    fn: () => T,
  ): T {
    const span = startSpan("ashe_agent.agent_db.operation", {
      "ashe_agent.agent_db.operation": operation,
    })
    const startedAt = performance.now()
    let errorClass: AgentDbError["code"] | "internal" | undefined
    try {
      return fn()
    } catch (error) {
      errorClass = error instanceof AgentDbError ? error.code : "internal"
      throw error
    } finally {
      endSpan(span, {}, errorClass)
      recordDuration("ashe_agent.agent_db.duration", (performance.now() - startedAt) / 1000, {
        "ashe_agent.agent_db.operation": operation,
        ...(errorClass === undefined ? {} : { "error.type": errorClass }),
      })
    }
  }

  private listRegularDbNames(): ReadonlyArray<string> {
    if (!assertSafeDir(this.dir, false)) return []
    const entries = readdirSync(this.dir).sort()
    const names: Array<string> = []
    for (const entry of entries) {
      const fullPath = join(this.dir, entry)
      const stat = lstatOrNull(fullPath)
      if (stat === null) continue
      if (stat.isSymbolicLink()) {
        throw new AgentDbError("agent_db_invalid_name", "symlinks are forbidden in agent-dbs directory")
      }
      if (!stat.isFile()) continue
      const parsed = parseSidecarOrDbName(entry)
      if (parsed?.kind === "db") names.push(parsed.name)
    }
    return names
  }

  list(): ReadonlyArray<AgentDbSummary> {
    return this.trace("list", () => {
      if (!assertSafeDir(this.dir, false)) return []
      const entries = readdirSync(this.dir).sort()
      const summaries: Array<AgentDbSummary> = []
      for (const entry of entries) {
        const fullPath = join(this.dir, entry)
        const stat = lstatOrNull(fullPath)
        if (stat === null) continue
        if (stat.isSymbolicLink()) {
          throw new AgentDbError("agent_db_invalid_name", "symlinks are forbidden in agent-dbs directory")
        }
        if (!stat.isFile()) continue
        const parsed = parseSidecarOrDbName(entry)
        if (parsed?.kind !== "db") continue
        assertSafeRegularOrAbsent(`${fullPath}-wal`, `${parsed.name}.db-wal`)
        assertSafeRegularOrAbsent(`${fullPath}-shm`, `${parsed.name}.db-shm`)
        const db = this.openReadonly(fullPath)
        try {
          const row = db
            .query<{ count: number }, []>(
              "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
            )
            .get()
          summaries.push({
            name: parsed.name,
            bytes: stat.size,
            tableCount: row?.count ?? 0,
            updatedAt: Math.trunc(stat.mtimeMs),
          })
        } catch (error) {
          throw mapSqliteError(error)
        } finally {
          db.close()
        }
      }
      return summaries
    })
  }

  schema(name: string): AgentDbSchemaResult {
    return this.trace("schema", () => {
      const resolved = this.resolveSafePath(name)
      if (!assertSafeDir(this.dir, false)) {
        throw new AgentDbError("agent_db_not_found", `agent database ${JSON.stringify(resolved.name)} does not exist`)
      }
      const stat = assertSafeRegularOrAbsent(resolved.path, `${resolved.name}.db`)
      if (stat === null) {
        throw new AgentDbError("agent_db_not_found", `agent database ${JSON.stringify(resolved.name)} does not exist`)
      }
      assertSafeRegularOrAbsent(`${resolved.path}-wal`, `${resolved.name}.db-wal`)
      assertSafeRegularOrAbsent(`${resolved.path}-shm`, `${resolved.name}.db-shm`)

      const db = this.openReadonly(resolved.path)
      try {
        const tableRows = db
          .query<{ name: string; sql: string | null }, []>(
            "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all()
        const tables: Array<AgentDbTableSchema> = tableRows.map((table) => {
          const quoted = quoteIdent(table.name)
          const columns = db
            .query<
              { name: string; type: string; notnull: number; dflt_value: string | null; pk: number },
              []
            >(`PRAGMA table_info(${quoted})`)
            .all()
            .map((col) => ({
              name: col.name,
              type: col.type,
              notNull: col.notnull !== 0,
              defaultValue: col.dflt_value,
              primaryKey: col.pk,
            }))
          const indexes = db
            .query<{ name: string; unique: number; origin: string }, []>(`PRAGMA index_list(${quoted})`)
            .all()
            .map((idx) => {
              const idxCols = db
                .query<{ name: string | null }, []>(`PRAGMA index_info(${quoteIdent(idx.name)})`)
                .all()
                .map((c) => c.name ?? "")
              return {
                name: idx.name,
                unique: idx.unique !== 0,
                origin: idx.origin,
                columns: idxCols,
              }
            })
          const foreignKeys = db
            .query<
              { id: number; table: string; from: string; to: string | null; on_update: string; on_delete: string },
              []
            >(`PRAGMA foreign_key_list(${quoted})`)
            .all()
            .map((fk) => ({
              id: fk.id,
              table: fk.table,
              from: fk.from,
              to: fk.to,
              onUpdate: fk.on_update,
              onDelete: fk.on_delete,
            }))
          return {
            name: table.name,
            sql: table.sql,
            columns,
            indexes,
            foreignKeys,
          }
        })

        const views = db
          .query<{ name: string; sql: string | null }, []>(
            "SELECT name, sql FROM sqlite_master WHERE type = 'view' ORDER BY name",
          )
          .all()

        return {
          name: resolved.name,
          tables,
          views,
        }
      } catch (error) {
        throw mapSqliteError(error)
      } finally {
        db.close()
      }
    })
  }

  query(name: string, sql: string, params?: AgentDbParams): AgentDbQueryResult {
    return this.trace("query", () => {
      const resolved = this.resolveSafePath(name)
      validateAgentSql(sql, "query")
      if (!assertSafeDir(this.dir, false)) {
        throw new AgentDbError("agent_db_not_found", `agent database ${JSON.stringify(resolved.name)} does not exist`)
      }
      const stat = assertSafeRegularOrAbsent(resolved.path, `${resolved.name}.db`)
      if (stat === null) {
        throw new AgentDbError("agent_db_not_found", `agent database ${JSON.stringify(resolved.name)} does not exist`)
      }
      assertSafeRegularOrAbsent(`${resolved.path}-wal`, `${resolved.name}.db-wal`)
      assertSafeRegularOrAbsent(`${resolved.path}-shm`, `${resolved.name}.db-shm`)

      const db = this.openReadonly(resolved.path)
      try {
        const stmt = db.prepare(sql)
        const columns = [...stmt.columnNames]
        const rows: Array<Record<string, unknown>> = []
        let truncated = false

        const baseBytes = Buffer.byteLength(
          JSON.stringify({ name: resolved.name, columns, rows: [], truncated: false }),
          "utf8",
        )
        let currentBytes = baseBytes

        const args = bindArgs(params) as [SQLQueryBindings]
        for (const rawRow of stmt.iterate(...args) as IterableIterator<Record<string, unknown>>) {
          if (rows.length >= this.maxQueryRows) {
            truncated = true
            break
          }
          const normalized = normalizeRow(rawRow)
          const rowBytes = Buffer.byteLength(JSON.stringify(normalized), "utf8") + (rows.length > 0 ? 1 : 0)
          if (currentBytes + rowBytes > this.maxResultBytes) {
            truncated = true
            break
          }
          rows.push(normalized)
          currentBytes += rowBytes
        }

        return {
          name: resolved.name,
          columns,
          rows,
          truncated,
        }
      } catch (error) {
        throw mapSqliteError(error)
      } finally {
        db.close()
      }
    })
  }

  execute(name: string, statements: ReadonlyArray<AgentDbStatement>): AgentDbExecuteResult {
    return this.trace("execute", () => {
      const resolved = this.resolveSafePath(name)
      if (statements.length === 0) {
        throw new AgentDbError("agent_db_forbidden_sql", "db_execute requires at least one SQL statement")
      }
      for (const stmt of statements) {
        validateAgentSql(stmt.sql, "execute")
      }

      assertSafeDir(this.dir, true)
      const existingStat = assertSafeRegularOrAbsent(resolved.path, `${resolved.name}.db`)
      assertSafeRegularOrAbsent(`${resolved.path}-wal`, `${resolved.name}.db-wal`)
      assertSafeRegularOrAbsent(`${resolved.path}-shm`, `${resolved.name}.db-shm`)

      const existedBefore = existingStat !== null
      if (!existedBefore) {
        const existingNames = this.listRegularDbNames()
        if (existingNames.length >= this.maxDatabases) {
          throw new AgentDbError(
            "agent_db_limit_exceeded",
            `cannot create database ${JSON.stringify(resolved.name)}: maximum of ${this.maxDatabases} agent databases reached`,
          )
        }
      }

      let db: Database | undefined
      let failed = false
      try {
        db = this.openReadWrite(resolved.path)
        db.run("BEGIN IMMEDIATE")
        const results: Array<AgentDbStatementOutcome> = []
        for (const entry of statements) {
          const stmt = db.prepare(entry.sql)
          const args = bindArgs(entry.params) as [SQLQueryBindings]
          const info = stmt.run(...args)
          results.push({
            changes: info.changes,
            lastInsertRowid: normalizeRowid(info.lastInsertRowid),
          })
        }
        db.run("COMMIT")
        return {
          name: resolved.name,
          created: !existedBefore,
          results,
        }
      } catch (error) {
        failed = true
        if (db?.inTransaction) {
          try {
            db.run("ROLLBACK")
          } catch {}
        }
        throw mapSqliteError(error)
      } finally {
        db?.close()
        if (failed && !existedBefore) {
          for (const candidate of [resolved.path, `${resolved.path}-wal`, `${resolved.path}-shm`]) {
            try {
              const stat = lstatOrNull(candidate)
              if (stat !== null && !stat.isSymbolicLink() && stat.isFile()) {
                unlinkSync(candidate)
              }
            } catch {}
          }
        }
      }
    })
  }

  delete(name: string): AgentDbDeleteResult {
    return this.trace("delete", () => {
      const resolved = this.resolveSafePath(name)
      if (!assertSafeDir(this.dir, false)) {
        throw new AgentDbError("agent_db_not_found", `agent database ${JSON.stringify(resolved.name)} does not exist`)
      }
      const stat = assertSafeRegularOrAbsent(resolved.path, `${resolved.name}.db`)
      if (stat === null) {
        throw new AgentDbError("agent_db_not_found", `agent database ${JSON.stringify(resolved.name)} does not exist`)
      }
      assertSafeRegularOrAbsent(`${resolved.path}-wal`, `${resolved.name}.db-wal`)
      assertSafeRegularOrAbsent(`${resolved.path}-shm`, `${resolved.name}.db-shm`)

      removeSafeFile(resolved.path)
      removeSafeFile(`${resolved.path}-wal`)
      removeSafeFile(`${resolved.path}-shm`)
      return { name: resolved.name, deleted: true }
    })
  }
}

const fsyncFile = (path: string): void => {
  const fd = openSync(path, "r")
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

const fsyncDirectory = (dir: string): void => {
  const fd = openSync(dir, "r")
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

const pruneStaleDumps = (destDir: string, keepNames: ReadonlySet<string>): ReadonlyArray<string> => {
  const pruned: Array<string> = []
  for (const entry of readdirSync(destDir).sort()) {
    if (!entry.endsWith(".db")) continue
    const fullPath = join(destDir, entry)
    const stat = lstatOrNull(fullPath)
    if (stat === null || stat.isSymbolicLink() || !stat.isFile()) continue
    const stem = entry.slice(0, -3)
    if (!keepNames.has(stem)) {
      unlinkSync(fullPath)
      pruned.push(entry)
    }
  }
  return pruned
}

/**
 * Stages consistent `VACUUM INTO` copies of every valid named agent SQLite database
 * under `<state-dir>/agent-dbs/` into `<dest-dir>`, atomically renames all staged
 * copies into place only after every database succeeds, and prunes stale regular
 * `*.db` dumps in `<dest-dir>` only after full success.
 */
export const dumpAgentDbs = (stateDir: string, destDir: string): DumpAgentDbsResult => {
  const sourceDir = join(resolve(stateDir), "agent-dbs")
  const targetDir = resolve(destDir)

  if (targetDir === sourceDir) {
    throw new Error(`dump destination ${targetDir} must differ from agent-dbs source directory`)
  }

  const existingDest = lstatOrNull(targetDir)
  if (existingDest !== null && (existingDest.isSymbolicLink() || !existingDest.isDirectory())) {
    throw new Error(`dump destination ${targetDir} must be a regular directory, not a symlink or file`)
  }

  const existingSource = lstatOrNull(sourceDir)
  if (existingSource !== null && (existingSource.isSymbolicLink() || !existingSource.isDirectory())) {
    throw new Error(`agent-dbs directory ${sourceDir} must be a regular directory, not a symlink or file`)
  }

  if (existingSource === null) {
    if (existingDest === null) {
      mkdirSync(targetDir, { recursive: true, mode: 0o700 })
      chmodSync(targetDir, 0o700)
      return { dumped: [], pruned: [] }
    }
    const pruned = pruneStaleDumps(targetDir, new Set())
    if (pruned.length > 0) fsyncDirectory(targetDir)
    return { dumped: [], pruned }
  }

  // Upfront validate every entry under <state-dir>/agent-dbs before touching <dest-dir>.
  const entries = readdirSync(sourceDir).sort()
  const sources: Array<{ readonly name: string; readonly path: string }> = []
  for (const entry of entries) {
    const fullPath = join(sourceDir, entry)
    const stat = lstatOrNull(fullPath)
    if (stat === null) continue
    if (stat.isSymbolicLink()) {
      throw new Error(`refusing symlink in agent-dbs directory: ${entry}`)
    }
    if (!stat.isFile()) {
      throw new Error(`refusing non-regular entry in agent-dbs directory: ${entry}`)
    }
    if (entry.endsWith(".db")) {
      const stem = entry.slice(0, -3)
      if (!isValidAgentDbName(stem)) {
        throw new Error(`refusing invalid agent database filename: ${entry}`)
      }
      sources.push({ name: stem, path: fullPath })
    } else if (entry.endsWith(".db-wal") || entry.endsWith(".db-shm")) {
      const stem = entry.slice(0, -7)
      if (!isValidAgentDbName(stem)) {
        throw new Error(`refusing invalid agent database sidecar filename: ${entry}`)
      }
    } else {
      throw new Error(`refusing unexpected file in agent-dbs directory: ${entry}`)
    }
  }

  if (existingDest === null) {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 })
    chmodSync(targetDir, 0o700)
  }

  if (sources.length === 0) {
    const pruned = pruneStaleDumps(targetDir, new Set())
    if (pruned.length > 0) fsyncDirectory(targetDir)
    return { dumped: [], pruned }
  }

  // Stage every VACUUM INTO copy to a sibling temp file before renaming any destination.
  const staged: Array<{ readonly name: string; readonly tempPath: string; readonly destPath: string }> = []
  try {
    for (const source of sources) {
      const destPath = join(targetDir, `${source.name}.db`)
      const existingFile = lstatOrNull(destPath)
      if (existingFile !== null && (existingFile.isSymbolicLink() || !existingFile.isFile())) {
        throw new Error(`dump destination entry ${source.name}.db must be a regular non-symlink file`)
      }
      const tempPath = join(targetDir, `.${source.name}.db.tmp-${crypto.randomUUID()}`)
      staged.push({ name: source.name, tempPath, destPath })
      const db = new Database(source.path, { readonly: true, strict: true })
      try {
        db.run("PRAGMA busy_timeout = 5000")
        db.query("VACUUM INTO ?").run(tempPath)
      } finally {
        db.close()
      }
      chmodSync(tempPath, 0o600)
      fsyncFile(tempPath)
    }
  } catch (error) {
    for (const item of staged) {
      try {
        unlinkSync(item.tempPath)
      } catch {}
    }
    throw error
  }

  // Every staged dump succeeded; rename all into place, prune stale dumps, then fsync directory.
  const keepNames = new Set(sources.map((s) => s.name))
  for (const item of staged) {
    renameSync(item.tempPath, item.destPath)
  }
  const pruned = pruneStaleDumps(targetDir, keepNames)
  try {
    fsyncDirectory(targetDir)
  } catch (error) {
    throw new Error(`agent database dumps are in place in ${targetDir}, but flushing the directory failed`, {
      cause: error,
    })
  }
  return {
    dumped: sources.map((s) => s.name),
    pruned,
  }
}
