/// <reference path="./types.d.ts" />
import m0001 from "../../migrations/0001_chess_init.sql" with { type: "text" }

/**
 * The migration directory `packages/web/chess/migrations`, embedded so a
 * compiled web binary carries it. A conformance test keeps this list equal
 * to the directory's files.
 */
export const chessMigrationFiles: ReadonlyArray<{ readonly file: string; readonly sql: string }> = [
  { file: "0001_chess_init.sql", sql: m0001 },
]
