import type { Database } from "bun:sqlite"
import { Context, Effect, Layer } from "effect"
import { openDatabase, openDatabaseReadonly } from "@ashe-agent/platform/store/database"

export { openDatabase, openDatabaseReadonly }

/** The database file's name in its directory. */
export const DATABASE_FILE = "ashe-agent.db"

/**
 * The database file, in the state directory's `database` directory, which
 * holds only it and its WAL and shared-memory files.
 */
export const databasePath = (stateDir: string) => `${stateDir}/database/${DATABASE_FILE}`

/** The server's open database, closed when its layer is released. */
export class Store extends Context.Service<Store, { readonly db: Database }>()("ashe-agent/store/Store") {
  static readonly layer = (path: string) =>
    Layer.effect(
      Store,
      Effect.acquireRelease(
        Effect.sync(() => openDatabase(path)),
        (db) => Effect.sync(() => db.close()),
      ).pipe(Effect.map((db) => Store.of({ db }))),
    )
}
