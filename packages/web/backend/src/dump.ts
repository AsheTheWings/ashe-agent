import { Database } from "bun:sqlite"
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync } from "node:fs"
import { basename, dirname, join } from "node:path"

const stageVacuumCopy = (source: string, temporary: string): void => {
  const db = new Database(source, { readonly: true, strict: true })
  try {
    db.run("PRAGMA busy_timeout = 5000")
    db.query("VACUUM INTO ?").run(temporary)
  } finally {
    db.close()
  }
  chmodSync(temporary, 0o600)
  const file = openSync(temporary, "r")
  try {
    fsyncSync(file)
  } finally {
    closeSync(file)
  }
}

export type WebDumpResult = {
  readonly webDestination: string
  readonly chessDestination: string | null
}

/**
 * Atomically dumps `web.sqlite` to `destination` and, when `chessSource` exists,
 * stages and fsyncs `chess.sqlite` beside it before renaming both into place at mode `0600`.
 * Refuses when `basename(destination) === "chess.sqlite"` so the two dumps cannot collide.
 */
export const dumpWebDatabases = (
  webSource: string,
  chessSource: string,
  destination: string,
): WebDumpResult => {
  if (basename(destination) === "chess.sqlite") {
    throw new Error("destination filename must not be chess.sqlite (reserved for the sibling chess database dump)")
  }
  const destDir = dirname(destination)
  mkdirSync(destDir, { recursive: true, mode: 0o700 })

  const hasChess = existsSync(chessSource)
  const chessDestination = hasChess ? join(destDir, "chess.sqlite") : null
  const webTemp = join(destDir, `.${basename(destination)}.tmp-${crypto.randomUUID()}`)
  const chessTemp = hasChess ? join(destDir, `.chess.sqlite.tmp-${crypto.randomUUID()}`) : null

  const directory = openSync(destDir, "r")
  try {
    try {
      stageVacuumCopy(webSource, webTemp)
      if (chessTemp !== null) {
        stageVacuumCopy(chessSource, chessTemp)
      }
      renameSync(webTemp, destination)
      if (chessTemp !== null && chessDestination !== null) {
        renameSync(chessTemp, chessDestination)
      }
    } catch (error) {
      for (const temp of [webTemp, chessTemp]) {
        if (temp !== null) {
          try {
            unlinkSync(temp)
          } catch {}
        }
      }
      throw error
    }
    try {
      fsyncSync(directory)
    } catch (error) {
      throw new Error(`the dump is in place at ${destination}, but flushing its directory failed`, { cause: error })
    }
  } finally {
    closeSync(directory)
  }

  return { webDestination: destination, chessDestination }
}
