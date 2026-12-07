import { createHash } from "node:crypto"
import type { Database } from "bun:sqlite"
import { chessMigrationFiles } from "./migration-files.ts"

export type ChessMigration = {
  readonly name: string
  readonly sha256: string
  readonly sql: string
}

export class ChessMigrationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ChessMigrationError"
  }
}

const FILE_NAME = /^(\d{4})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/
const LEDGER = "chess_schema_migrations"

const ledgerExists = (db: Database): boolean =>
  db.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${LEDGER}'`).get() !== null

const createLedger = (db: Database) =>
  db.run(
    `CREATE TABLE ${LEDGER} (
      position INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      sha256 TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    ) STRICT`,
  )

/** Validates and hashes the embedded Chess SQLite migrations, ordered strictly from 0001. */
export const embeddedChessMigrations = (
  files: ReadonlyArray<{ readonly file: string; readonly sql: string }> = chessMigrationFiles,
): ReadonlyArray<ChessMigration> => {
  const entries = files.map((entry) => {
    const match = FILE_NAME.exec(entry.file)
    if (match === null) throw new ChessMigrationError(`chess migration ${entry.file} is not named NNNN_name.sql`)
    return {
      position: Number(match[1]),
      name: entry.file,
      sha256: createHash("sha256").update(entry.sql).digest("hex"),
      sql: entry.sql,
    }
  })
  entries.sort((left, right) => left.position - right.position)
  entries.forEach((entry, index) => {
    if (index > 0 && entry.position === entries[index - 1]!.position) {
      throw new ChessMigrationError(`two chess migrations have position ${entry.position}`)
    }
    if (entry.position !== index + 1) {
      throw new ChessMigrationError(`chess migration ${entry.name} is out of position`)
    }
  })
  return entries.map(({ name, sha256, sql }) => ({ name, sha256, sql }))
}

export type ChessMigrationStatus = {
  readonly applied: ReadonlyArray<{ readonly position: number; readonly name: string }>
  readonly pending: ReadonlyArray<string>
}

export const readChessMigrationStatus = (
  db: Database,
  migrations: ReadonlyArray<ChessMigration> = embeddedChessMigrations(),
): ChessMigrationStatus => {
  const applied = ledgerExists(db)
    ? db
        .query<{ position: number; name: string; sha256: string }, []>(`SELECT position, name, sha256 FROM ${LEDGER} ORDER BY position`)
        .all()
    : []
  if (applied.length > migrations.length) {
    throw new ChessMigrationError("the chess database has migrations this build does not know")
  }
  for (const [index, row] of applied.entries()) {
    const migration = migrations[index]
    if (migration === undefined || row.position !== index + 1 || row.name !== migration.name || row.sha256 !== migration.sha256) {
      throw new ChessMigrationError(`chess migration drift at position ${index + 1}`)
    }
  }
  return { applied, pending: migrations.slice(applied.length).map((migration) => migration.name) }
}

/** Applies every pending Chess migration in one transaction each under `BEGIN IMMEDIATE`. */
export const applyChessMigrations = (
  db: Database,
  migrations: ReadonlyArray<ChessMigration> = embeddedChessMigrations(),
): number => {
  db.run("BEGIN IMMEDIATE")
  let status: ChessMigrationStatus
  try {
    if (!ledgerExists(db)) createLedger(db)
    status = readChessMigrationStatus(db, migrations)
    db.run("COMMIT")
  } catch (error) {
    if (db.inTransaction) db.run("ROLLBACK")
    throw error
  }
  for (const [offset] of status.pending.entries()) {
    const position = status.applied.length + offset + 1
    const migration = migrations[position - 1]!
    db.run("BEGIN IMMEDIATE")
    try {
      const current = readChessMigrationStatus(db, migrations)
      if (current.applied.length !== position - 1) {
        throw new ChessMigrationError("another process changed the chess migration ledger while migrating")
      }
      db.exec(migration.sql)
      db.run(`INSERT INTO ${LEDGER} (position, name, sha256, applied_at) VALUES (?, ?, ?, ?)`, [
        position,
        migration.name,
        migration.sha256,
        Date.now(),
      ])
      db.run("COMMIT")
    } catch (error) {
      if (db.inTransaction) db.run("ROLLBACK")
      if (error instanceof ChessMigrationError) throw error
      throw new ChessMigrationError(`${migration.name} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return status.pending.length
}
