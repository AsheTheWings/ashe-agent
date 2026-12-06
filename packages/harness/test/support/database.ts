import { Database } from "bun:sqlite"
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { openDatabase } from "../../src/store/database.ts"
import { migrationFiles } from "../../src/store/migration-files.ts"
import { applyMigrations, discoverMigrations } from "../../src/store/migrations.ts"

let migratedTemplateBytes: Uint8Array | null = null

/** Serialized bytes of a freshly migrated harness database, built once per isolated test file. */
const migratedTemplate = (): Uint8Array => {
  if (migratedTemplateBytes === null) {
    const template = new Database(":memory:", { strict: true })
    try {
      template.run("PRAGMA foreign_keys = ON")
      applyMigrations(template, discoverMigrations(migrationFiles))
      migratedTemplateBytes = template.serialize()
    } finally {
      template.close()
    }
  }
  return migratedTemplateBytes
}

/**
 * Opens a migrated run-owned SQLite file at `path`. When `path` is absent, seeds
 * it from the pre-migrated template with a fresh `harness_id`; when `path`
 * already exists (such as a restart test), preserves its data and applies any
 * pending migrations.
 */
export const openMigratedTestDatabase = (path: string): Database => {
  if (existsSync(path)) {
    const db = openDatabase(path)
    try {
      applyMigrations(db, discoverMigrations(migrationFiles))
    } catch (error) {
      db.close()
      throw error
    }
    return db
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, migratedTemplate(), { mode: 0o600 })
  chmodSync(path, 0o600)
  const db = openDatabase(path)
  try {
    db.run("UPDATE harness_identity SET harness_id = lower(hex(randomblob(16))) WHERE singleton = 1")
  } catch (error) {
    db.close()
    throw error
  }
  return db
}
