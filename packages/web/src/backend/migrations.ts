import { createHash } from "node:crypto"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { Database } from "bun:sqlite"

export type Migration = { readonly name: string; readonly sha256: string; readonly sql: string }

export class MigrationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "MigrationError"
  }
}

const FILE_NAME = /^(\d{4})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/
const LEDGER = "web_schema_migrations"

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

/** Reads the ordered SQL migrations from their directory; every entry must be named `NNNN_name.sql` from `0001`. */
export const discoverMigrations = (directory: string): ReadonlyArray<Migration> => {
  if (!statSync(directory).isDirectory()) throw new MigrationError(`${directory} is not a migration directory`)
  const entries = readdirSync(directory).map((name) => {
    const match = FILE_NAME.exec(name)
    if (match === null) throw new MigrationError(`migration ${name} is not named NNNN_name.sql`)
    const sql = readFileSync(join(directory, name), "utf8")
    return { position: Number(match[1]), name, sha256: createHash("sha256").update(sql).digest("hex"), sql }
  })
  entries.sort((left, right) => left.position - right.position)
  entries.forEach((entry, index) => {
    if (index > 0 && entry.position === entries[index - 1]!.position) {
      throw new MigrationError(`two web migrations have position ${entry.position}`)
    }
    if (entry.position !== index + 1) {
      throw new MigrationError(`web migration ${entry.name} is out of position`)
    }
  })
  return entries.map(({ name, sha256, sql }) => ({ name, sha256, sql }))
}

export type MigrationStatus = {
  readonly applied: ReadonlyArray<{ readonly position: number; readonly name: string }>
  readonly pending: ReadonlyArray<string>
}

export const readMigrationStatus = (db: Database, migrations: ReadonlyArray<Migration>): MigrationStatus => {
  const applied = ledgerExists(db)
    ? db
        .query<{ position: number; name: string; sha256: string }, []>(`SELECT position, name, sha256 FROM ${LEDGER} ORDER BY position`)
        .all()
    : []
  if (applied.length > migrations.length) throw new MigrationError("the web database has migrations this build does not know")
  for (const [index, row] of applied.entries()) {
    const migration = migrations[index]
    if (migration === undefined || row.position !== index + 1 || row.name !== migration.name || row.sha256 !== migration.sha256) {
      throw new MigrationError(`web migration drift at position ${index + 1}`)
    }
  }
  return { applied, pending: migrations.slice(applied.length).map((migration) => migration.name) }
}

/** Applies every pending migration in one transaction each after validating the ledger under `BEGIN IMMEDIATE`. */
export const applyMigrations = (db: Database, migrations: ReadonlyArray<Migration>): number => {
  db.run("BEGIN IMMEDIATE")
  let status: MigrationStatus
  try {
    if (!ledgerExists(db)) createLedger(db)
    status = readMigrationStatus(db, migrations)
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
      const current = readMigrationStatus(db, migrations)
      if (current.applied.length !== position - 1) {
        throw new MigrationError("another process changed the web migration ledger while migrating")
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
      if (error instanceof MigrationError) throw error
      throw new MigrationError(`${migration.name} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return status.pending.length
}
