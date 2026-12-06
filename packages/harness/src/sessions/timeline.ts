import type { Database } from "bun:sqlite"
import type { Entry, EntryKind, NewEntry } from "../context/entries.ts"

/** Who records an entry: its owning turn and the checkpoint window current then. */
export interface EntryOwner {
  readonly runId: string
  readonly windowPosition: number
}

interface EntryRow {
  number: number
  run_id: string
  kind: EntryKind
  fields: string
  resolves: string
  window_position: number
  trimmed: number
}

const toEntry = (row: EntryRow): Entry => ({
  number: row.number,
  kind: row.kind,
  fields: JSON.parse(row.fields),
  resolves: JSON.parse(row.resolves),
  trimmed: row.trimmed === 1,
  runId: row.run_id,
  windowPosition: row.window_position,
})

/**
 * A session's timelines: entries in one numbered sequence and their trims.
 * Every row is owned by the turn that made it, so a rewind deletes the rows
 * of the turns it removes and a fork copies those of the turns it keeps.
 */
export class Timeline {
  constructor(readonly db: Database) {}

  /** Every entry of the session in number order. */
  entries(sessionId: string): ReadonlyArray<Entry> {
    return this.db
      .query<EntryRow, [string]>(
        `SELECT e.number, e.run_id, e.kind, e.fields, e.resolves, e.window_position,
            (SELECT count(*) FROM timeline_trims t WHERE t.session_id = e.session_id AND t.number = e.number) AS trimmed
          FROM timeline_entries e WHERE e.session_id = ? ORDER BY e.number`,
      )
      .all(sessionId)
      .map(toEntry)
  }

  /** Records `entry` under the session's next number. */
  append(sessionId: string, owner: EntryOwner, entry: NewEntry, revision: string | null, at: number): Entry {
    const number =
      (this.db.query<{ n: number | null }, [string]>("SELECT max(number) AS n FROM timeline_entries WHERE session_id = ?").get(sessionId)?.n ??
        0) + 1
    this.db
      .query(
        `INSERT INTO timeline_entries (session_id, number, run_id, kind, fields, resolves, prompt_revision, window_position, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        number,
        owner.runId,
        entry.kind,
        JSON.stringify(entry.fields),
        JSON.stringify(entry.resolves ?? []),
        revision,
        owner.windowPosition,
        at,
      )
    return {
      number,
      kind: entry.kind,
      fields: entry.fields,
      resolves: entry.resolves ?? [],
      trimmed: false,
      runId: owner.runId,
      windowPosition: owner.windowPosition,
    }
  }

  /** Trims `numbers` from the primary timeline, owned by the workflow turn `runId`. */
  trim(sessionId: string, runId: string, numbers: ReadonlyArray<number>) {
    const insert = this.db.query("INSERT INTO timeline_trims (session_id, number, run_id) VALUES (?, ?, ?)")
    for (const number of numbers) insert.run(sessionId, number, runId)
  }

  /** The entries the turn `runId` trimmed, in number order. */
  trimmedBy(sessionId: string, runId: string): ReadonlyArray<number> {
    return this.db
      .query<{ number: number }, [string, string]>("SELECT number FROM timeline_trims WHERE session_id = ? AND run_id = ? ORDER BY number")
      .all(sessionId, runId)
      .map((row) => row.number)
  }

  /** Copies into `target` the timeline rows of `source` that the turns `runIds` own, keeping their numbers. */
  copy(source: string, target: string, runIds: ReadonlyArray<string>) {
    const kept = JSON.stringify(runIds)
    const owned = "run_id IN (SELECT value FROM json_each(?))"
    const statements = [
      `INSERT INTO timeline_entries (session_id, number, run_id, kind, fields, resolves, prompt_revision, window_position, created_at)
        SELECT ?, number, run_id, kind, fields, resolves, prompt_revision, window_position, created_at FROM timeline_entries
        WHERE session_id = ? AND ${owned}`,
      `INSERT INTO timeline_trims (session_id, number, run_id) SELECT ?, number, run_id FROM timeline_trims WHERE session_id = ? AND ${owned}`,
    ]
    for (const statement of statements) this.db.query(statement).run(target, source, kept)
  }
}
