import type { Database } from "bun:sqlite"
import type {
  ChessAnnotationRecord,
  ChessArrow,
  ChessAutoPausedReason,
  ChessColor,
  ChessGameDetail,
  ChessGameMode,
  ChessGameResult,
  ChessGameStatus,
  ChessGameSummary,
  ChessGlyph,
  ChessHighlight,
  ChessHistoryAnnotatedMove,
  ChessHistoryResult,
  ChessMoveClassification,
  ChessMoveRecord,
  ChessSeat,
  ChessSeatKind,
  ChessSeats,
  ChessTermination,
} from "../shared/types.ts"

type GameRow = {
  readonly id: string
  readonly title: string
  readonly session_id: string | null
  readonly mode: ChessGameMode
  readonly white_seat_json: string
  readonly black_seat_json: string
  readonly initial_fen: string
  readonly current_fen: string
  readonly pgn: string
  readonly turn: ChessColor
  readonly ply: number
  readonly in_check: number
  readonly status: ChessGameStatus
  readonly result: ChessGameResult
  readonly termination: ChessTermination
  readonly opening: string | null
  readonly eco: string | null
  readonly auto_budget: number
  readonly auto_plies_used: number
  readonly auto_paused: number
  readonly auto_paused_reason: ChessAutoPausedReason
  readonly step_seq: number
  readonly revision: number
  readonly created_at: number
  readonly updated_at: number
}

type MoveRow = {
  readonly id: number
  readonly game_id: string
  readonly ply: number
  readonly san: string
  readonly uci: string
  readonly from_square: string
  readonly to_square: string
  readonly promotion: string | null
  readonly fen_after: string
  readonly actor_kind: ChessSeatKind
  readonly actor_session_id: string | null
  readonly eval_cp: number | null
  readonly eval_mate: number | null
  readonly classification: ChessMoveClassification | null
  readonly best_move_uci: string | null
  readonly created_at: number
}

type AnnotationRow = {
  readonly id: string
  readonly game_id: string
  readonly ply: number
  readonly author_kind: ChessSeatKind
  readonly author_session_id: string | null
  readonly comment: string
  readonly glyph: ChessGlyph | null
  readonly arrows_json: string
  readonly highlights_json: string
  readonly created_at: number
}

const parseSeat = (raw: string): ChessSeat => JSON.parse(raw) as ChessSeat

const mapGameSummary = (row: GameRow, engineThinking = false): ChessGameSummary => ({
  id: row.id,
  title: row.title,
  sessionId: row.session_id,
  mode: row.mode,
  seats: {
    white: parseSeat(row.white_seat_json),
    black: parseSeat(row.black_seat_json),
  },
  initialFen: row.initial_fen,
  currentFen: row.current_fen,
  turn: row.turn,
  ply: row.ply,
  inCheck: row.in_check === 1,
  status: row.status,
  result: row.result,
  termination: row.termination,
  opening: row.opening,
  eco: row.eco,
  autoBudget: row.auto_budget,
  autoPliesUsed: row.auto_plies_used,
  autoPaused: row.auto_paused === 1,
  autoPausedReason: row.auto_paused_reason,
  stepSeq: row.step_seq,
  revision: row.revision,
  engineThinking,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

const mapMove = (row: MoveRow): ChessMoveRecord => ({
  id: row.id,
  gameId: row.game_id,
  ply: row.ply,
  san: row.san,
  uci: row.uci,
  fromSquare: row.from_square,
  toSquare: row.to_square,
  promotion: row.promotion,
  fenAfter: row.fen_after,
  actorKind: row.actor_kind,
  actorSessionId: row.actor_session_id,
  evalCp: row.eval_cp,
  evalMate: row.eval_mate,
  classification: row.classification,
  bestMoveUci: row.best_move_uci,
  createdAt: row.created_at,
})

const mapAnnotation = (row: AnnotationRow): ChessAnnotationRecord => ({
  id: row.id,
  gameId: row.game_id,
  ply: row.ply,
  authorKind: row.author_kind,
  authorSessionId: row.author_session_id,
  comment: row.comment,
  glyph: row.glyph,
  arrows: JSON.parse(row.arrows_json) as ReadonlyArray<ChessArrow>,
  highlights: JSON.parse(row.highlights_json) as ReadonlyArray<ChessHighlight>,
  createdAt: row.created_at,
})

export type CreateGameRowInput = {
  readonly id: string
  readonly title: string
  readonly sessionId: string | null
  readonly mode: ChessGameMode
  readonly seats: ChessSeats
  readonly initialFen: string
  readonly currentFen: string
  readonly pgn: string
  readonly turn: ChessColor
  readonly ply: number
  readonly inCheck: boolean
  readonly status: ChessGameStatus
  readonly result: ChessGameResult
  readonly termination: ChessTermination
  readonly opening: string | null
  readonly eco: string | null
  readonly autoBudget: number
  readonly autoPliesUsed: number
  readonly autoPaused: boolean
  readonly autoPausedReason: ChessAutoPausedReason
  readonly now: number
}

export type InsertMoveInput = {
  readonly gameId: string
  readonly ply: number
  readonly san: string
  readonly uci: string
  readonly fromSquare: string
  readonly toSquare: string
  readonly promotion: string | null
  readonly fenAfter: string
  readonly actorKind: ChessSeatKind
  readonly actorSessionId: string | null
  readonly createdAt: number
}

export type UpdateGameStateInput = {
  readonly id: string
  readonly expectedRevision?: number
  readonly currentFen: string
  readonly pgn: string
  readonly turn: ChessColor
  readonly ply: number
  readonly inCheck: boolean
  readonly status: ChessGameStatus
  readonly result: ChessGameResult
  readonly termination: ChessTermination
  readonly opening?: string | null
  readonly eco?: string | null
  readonly autoBudget?: number
  readonly autoPliesUsed?: number
  readonly autoPaused?: boolean
  readonly autoPausedReason?: ChessAutoPausedReason
  readonly stepSeq?: number
  readonly updatedAt: number
}

export type HistoryQueryOptions = {
  readonly sessionId?: string | null
  readonly mode?: ChessGameMode | null
  readonly status?: ChessGameStatus | null
  readonly opening?: string | null
  readonly includePgn?: boolean
  readonly limit?: number
  readonly notableLimit?: number
}

/** SQLite persistence layer for `chess.sqlite` (games, moves, annotations, and history queries). */
export class ChessStore {
  constructor(private readonly db: Database) {}

  database(): Database {
    return this.db
  }

  close(): void {
    this.db.close()
  }

  createGame(input: CreateGameRowInput, initialMoves: ReadonlyArray<InsertMoveInput> = []): ChessGameDetail {
    this.db.run("BEGIN IMMEDIATE")
    try {
      this.db.run(
        `INSERT INTO chess_games (
          id, title, session_id, mode, white_seat_json, black_seat_json,
          initial_fen, current_fen, pgn, turn, ply, in_check,
          status, result, termination, opening, eco,
          auto_budget, auto_plies_used, auto_paused, auto_paused_reason,
          step_seq, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)`,
        [
          input.id,
          input.title,
          input.sessionId,
          input.mode,
          JSON.stringify(input.seats.white),
          JSON.stringify(input.seats.black),
          input.initialFen,
          input.currentFen,
          input.pgn,
          input.turn,
          input.ply,
          input.inCheck ? 1 : 0,
          input.status,
          input.result,
          input.termination,
          input.opening,
          input.eco,
          input.autoBudget,
          input.autoPliesUsed,
          input.autoPaused ? 1 : 0,
          input.autoPausedReason,
          input.now,
          input.now,
        ],
      )
      for (const move of initialMoves) {
        this.db.run(
          `INSERT INTO chess_moves (
            game_id, ply, san, uci, from_square, to_square, promotion,
            fen_after, actor_kind, actor_session_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            move.gameId,
            move.ply,
            move.san,
            move.uci,
            move.fromSquare,
            move.toSquare,
            move.promotion,
            move.fenAfter,
            move.actorKind,
            move.actorSessionId,
            move.createdAt,
          ],
        )
      }
      this.db.run("COMMIT")
    } catch (error) {
      if (this.db.inTransaction) this.db.run("ROLLBACK")
      throw error
    }
    return this.getGame(input.id)!
  }

  listGames(
    options: { readonly sessionId?: string | null; readonly limit?: number } = {},
    thinkingIds: ReadonlySet<string> = new Set(),
  ): ReadonlyArray<ChessGameSummary> {
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200))
    const rows =
      options.sessionId !== undefined && options.sessionId !== null
        ? this.db
            .query<GameRow, [string, number]>(
              "SELECT * FROM chess_games WHERE session_id = ? ORDER BY updated_at DESC LIMIT ?",
            )
            .all(options.sessionId, limit)
        : this.db.query<GameRow, [number]>("SELECT * FROM chess_games ORDER BY updated_at DESC LIMIT ?").all(limit)
    return rows.map((row) => mapGameSummary(row, thinkingIds.has(row.id)))
  }

  getGameSummary(gameId: string, engineThinking = false): ChessGameSummary | null {
    const row = this.db.query<GameRow, [string]>("SELECT * FROM chess_games WHERE id = ?").get(gameId)
    return row === null ? null : mapGameSummary(row, engineThinking)
  }

  getGame(gameId: string, engineThinking = false): ChessGameDetail | null {
    const row = this.db.query<GameRow, [string]>("SELECT * FROM chess_games WHERE id = ?").get(gameId)
    if (row === null) return null
    const moves = this.db
      .query<MoveRow, [string]>("SELECT * FROM chess_moves WHERE game_id = ? ORDER BY ply ASC")
      .all(gameId)
      .map(mapMove)
    const annotations = this.db
      .query<AnnotationRow, [string]>(
        "SELECT * FROM chess_annotations WHERE game_id = ? ORDER BY ply ASC, created_at ASC",
      )
      .all(gameId)
      .map(mapAnnotation)
    return {
      ...mapGameSummary(row, engineThinking),
      pgn: row.pgn,
      moves,
      annotations,
    }
  }

  appendMove(gameUpdate: UpdateGameStateInput, move: InsertMoveInput): ChessGameDetail | null {
    this.db.run("BEGIN IMMEDIATE")
    try {
      const existing = this.db.query<GameRow, [string]>("SELECT * FROM chess_games WHERE id = ?").get(gameUpdate.id)
      if (existing === null) {
        this.db.run("ROLLBACK")
        return null
      }
      if (gameUpdate.expectedRevision !== undefined && existing.revision !== gameUpdate.expectedRevision) {
        this.db.run("ROLLBACK")
        return null
      }
      this.db.run(
        `INSERT INTO chess_moves (
          game_id, ply, san, uci, from_square, to_square, promotion,
          fen_after, actor_kind, actor_session_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          move.gameId,
          move.ply,
          move.san,
          move.uci,
          move.fromSquare,
          move.toSquare,
          move.promotion,
          move.fenAfter,
          move.actorKind,
          move.actorSessionId,
          move.createdAt,
        ],
      )
      this.db.run(
        `UPDATE chess_games
         SET current_fen = ?, pgn = ?, turn = ?, ply = ?, in_check = ?,
             status = ?, result = ?, termination = ?,
             opening = ?, eco = ?,
             auto_budget = ?, auto_plies_used = ?, auto_paused = ?, auto_paused_reason = ?,
             step_seq = ?, revision = revision + 1, updated_at = ?
         WHERE id = ?`,
        [
          gameUpdate.currentFen,
          gameUpdate.pgn,
          gameUpdate.turn,
          gameUpdate.ply,
          gameUpdate.inCheck ? 1 : 0,
          gameUpdate.status,
          gameUpdate.result,
          gameUpdate.termination,
          gameUpdate.opening !== undefined ? gameUpdate.opening : existing.opening,
          gameUpdate.eco !== undefined ? gameUpdate.eco : existing.eco,
          gameUpdate.autoBudget ?? existing.auto_budget,
          gameUpdate.autoPliesUsed ?? existing.auto_plies_used,
          gameUpdate.autoPaused !== undefined ? (gameUpdate.autoPaused ? 1 : 0) : existing.auto_paused,
          gameUpdate.autoPausedReason !== undefined ? gameUpdate.autoPausedReason : existing.auto_paused_reason,
          gameUpdate.stepSeq ?? existing.step_seq,
          gameUpdate.updatedAt,
          gameUpdate.id,
        ],
      )
      this.db.run("COMMIT")
    } catch (error) {
      if (this.db.inTransaction) this.db.run("ROLLBACK")
      throw error
    }
    return this.getGame(gameUpdate.id)
  }

  replacePositionAndMoves(
    gameUpdate: UpdateGameStateInput & { readonly initialFen?: string },
    moves: ReadonlyArray<InsertMoveInput>,
    options: { readonly truncateAnnotationsAfterPly?: number } = {},
  ): ChessGameDetail | null {
    this.db.run("BEGIN IMMEDIATE")
    try {
      const existing = this.db.query<GameRow, [string]>("SELECT * FROM chess_games WHERE id = ?").get(gameUpdate.id)
      if (existing === null) {
        this.db.run("ROLLBACK")
        return null
      }
      this.db.run("DELETE FROM chess_moves WHERE game_id = ?", [gameUpdate.id])
      if (options.truncateAnnotationsAfterPly !== undefined) {
        this.db.run("DELETE FROM chess_annotations WHERE game_id = ? AND ply > ?", [
          gameUpdate.id,
          options.truncateAnnotationsAfterPly,
        ])
      }
      for (const move of moves) {
        this.db.run(
          `INSERT INTO chess_moves (
            game_id, ply, san, uci, from_square, to_square, promotion,
            fen_after, actor_kind, actor_session_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            move.gameId,
            move.ply,
            move.san,
            move.uci,
            move.fromSquare,
            move.toSquare,
            move.promotion,
            move.fenAfter,
            move.actorKind,
            move.actorSessionId,
            move.createdAt,
          ],
        )
      }
      this.db.run(
        `UPDATE chess_games
         SET initial_fen = ?, current_fen = ?, pgn = ?, turn = ?, ply = ?, in_check = ?,
             status = ?, result = ?, termination = ?,
             opening = ?, eco = ?,
             auto_budget = ?, auto_plies_used = ?, auto_paused = ?, auto_paused_reason = ?,
             step_seq = ?, revision = revision + 1, updated_at = ?
         WHERE id = ?`,
        [
          gameUpdate.initialFen ?? existing.initial_fen,
          gameUpdate.currentFen,
          gameUpdate.pgn,
          gameUpdate.turn,
          gameUpdate.ply,
          gameUpdate.inCheck ? 1 : 0,
          gameUpdate.status,
          gameUpdate.result,
          gameUpdate.termination,
          gameUpdate.opening !== undefined ? gameUpdate.opening : existing.opening,
          gameUpdate.eco !== undefined ? gameUpdate.eco : existing.eco,
          gameUpdate.autoBudget ?? existing.auto_budget,
          gameUpdate.autoPliesUsed ?? existing.auto_plies_used,
          gameUpdate.autoPaused !== undefined ? (gameUpdate.autoPaused ? 1 : 0) : existing.auto_paused,
          gameUpdate.autoPausedReason !== undefined ? gameUpdate.autoPausedReason : existing.auto_paused_reason,
          gameUpdate.stepSeq ?? existing.step_seq,
          gameUpdate.updatedAt,
          gameUpdate.id,
        ],
      )
      this.db.run("COMMIT")
    } catch (error) {
      if (this.db.inTransaction) this.db.run("ROLLBACK")
      throw error
    }
    return this.getGame(gameUpdate.id)
  }

  truncateMovesAfterPly(gameUpdate: UpdateGameStateInput, keepPly: number): ChessGameDetail | null {
    this.db.run("BEGIN IMMEDIATE")
    try {
      const existing = this.db.query<GameRow, [string]>("SELECT * FROM chess_games WHERE id = ?").get(gameUpdate.id)
      if (existing === null) {
        this.db.run("ROLLBACK")
        return null
      }
      this.db.run("DELETE FROM chess_moves WHERE game_id = ? AND ply > ?", [gameUpdate.id, keepPly])
      this.db.run("DELETE FROM chess_annotations WHERE game_id = ? AND ply > ?", [gameUpdate.id, keepPly])
      this.db.run(
        `UPDATE chess_games
         SET current_fen = ?, pgn = ?, turn = ?, ply = ?, in_check = ?,
             status = ?, result = ?, termination = ?,
             auto_budget = ?, auto_plies_used = ?, auto_paused = ?, auto_paused_reason = ?,
             step_seq = ?, revision = revision + 1, updated_at = ?
         WHERE id = ?`,
        [
          gameUpdate.currentFen,
          gameUpdate.pgn,
          gameUpdate.turn,
          gameUpdate.ply,
          gameUpdate.inCheck ? 1 : 0,
          gameUpdate.status,
          gameUpdate.result,
          gameUpdate.termination,
          gameUpdate.autoBudget ?? existing.auto_budget,
          gameUpdate.autoPliesUsed ?? existing.auto_plies_used,
          gameUpdate.autoPaused !== undefined ? (gameUpdate.autoPaused ? 1 : 0) : existing.auto_paused,
          gameUpdate.autoPausedReason !== undefined ? gameUpdate.autoPausedReason : existing.auto_paused_reason,
          gameUpdate.stepSeq ?? existing.step_seq,
          gameUpdate.updatedAt,
          gameUpdate.id,
        ],
      )
      this.db.run("COMMIT")
    } catch (error) {
      if (this.db.inTransaction) this.db.run("ROLLBACK")
      throw error
    }
    return this.getGame(gameUpdate.id)
  }

  updateGameControl(input: {
    readonly id: string
    readonly status?: ChessGameStatus
    readonly result?: ChessGameResult
    readonly termination?: ChessTermination
    readonly pgn?: string
    readonly autoBudget?: number
    readonly autoPliesUsed?: number
    readonly autoPaused?: boolean
    readonly autoPausedReason?: ChessAutoPausedReason
    readonly stepSeq?: number
    readonly updatedAt: number
  }): ChessGameDetail | null {
    this.db.run("BEGIN IMMEDIATE")
    try {
      const existing = this.db.query<GameRow, [string]>("SELECT * FROM chess_games WHERE id = ?").get(input.id)
      if (existing === null) {
        this.db.run("ROLLBACK")
        return null
      }
      this.db.run(
        `UPDATE chess_games
         SET status = ?, result = ?, termination = ?, pgn = ?,
             auto_budget = ?, auto_plies_used = ?, auto_paused = ?, auto_paused_reason = ?,
             step_seq = ?, revision = revision + 1, updated_at = ?
         WHERE id = ?`,
        [
          input.status ?? existing.status,
          input.result ?? existing.result,
          input.termination !== undefined ? input.termination : existing.termination,
          input.pgn !== undefined ? input.pgn : existing.pgn,
          input.autoBudget ?? existing.auto_budget,
          input.autoPliesUsed ?? existing.auto_plies_used,
          input.autoPaused !== undefined ? (input.autoPaused ? 1 : 0) : existing.auto_paused,
          input.autoPausedReason !== undefined ? input.autoPausedReason : existing.auto_paused_reason,
          input.stepSeq ?? existing.step_seq,
          input.updatedAt,
          input.id,
        ],
      )
      this.db.run("COMMIT")
    } catch (error) {
      if (this.db.inTransaction) this.db.run("ROLLBACK")
      throw error
    }
    return this.getGame(input.id)
  }

  updateMoveEval(input: {
    readonly gameId: string
    readonly ply: number
    readonly expectedFenAfter?: string
    readonly expectedMoveId?: number
    readonly evalCp?: number | null
    readonly evalMate?: number | null
    readonly classification?: ChessMoveClassification | null
    readonly bestMoveUci?: string | null
    readonly updatedAt: number
  }): boolean {
    this.db.run("BEGIN IMMEDIATE")
    try {
      const move = this.db
        .query<MoveRow, [string, number]>("SELECT * FROM chess_moves WHERE game_id = ? AND ply = ?")
        .get(input.gameId, input.ply)
      if (
        move === null ||
        (input.expectedFenAfter !== undefined && move.fen_after !== input.expectedFenAfter) ||
        (input.expectedMoveId !== undefined && move.id !== input.expectedMoveId)
      ) {
        this.db.run("ROLLBACK")
        return false
      }
      this.db.run(
        `UPDATE chess_moves
         SET eval_cp = ?, eval_mate = ?, classification = ?, best_move_uci = ?
         WHERE game_id = ? AND ply = ?`,
        [
          input.evalCp !== undefined ? input.evalCp : move.eval_cp,
          input.evalMate !== undefined ? input.evalMate : move.eval_mate,
          input.classification !== undefined ? input.classification : move.classification,
          input.bestMoveUci !== undefined ? input.bestMoveUci : move.best_move_uci,
          input.gameId,
          input.ply,
        ],
      )
      this.db.run("UPDATE chess_games SET revision = revision + 1, updated_at = ? WHERE id = ?", [
        input.updatedAt,
        input.gameId,
      ])
      this.db.run("COMMIT")
    } catch (error) {
      if (this.db.inTransaction) this.db.run("ROLLBACK")
      throw error
    }
    return true
  }

  addAnnotation(input: {
    readonly id: string
    readonly gameId: string
    readonly ply: number
    readonly authorKind: ChessSeatKind
    readonly authorSessionId: string | null
    readonly comment: string
    readonly glyph: ChessGlyph | null
    readonly arrows: ReadonlyArray<ChessArrow>
    readonly highlights: ReadonlyArray<ChessHighlight>
    readonly evalCp?: number | null
    readonly evalMate?: number | null
    readonly classification?: ChessMoveClassification | null
    readonly bestMoveUci?: string | null
    readonly now: number
  }): ChessAnnotationRecord | null {
    this.db.run("BEGIN IMMEDIATE")
    try {
      const game = this.db
        .query<{ id: string; ply: number }, [string]>("SELECT id, ply FROM chess_games WHERE id = ?")
        .get(input.gameId)
      if (game === null || input.ply < 0 || input.ply > game.ply) {
        this.db.run("ROLLBACK")
        return null
      }
      this.db.run(
        `INSERT INTO chess_annotations (
          id, game_id, ply, author_kind, author_session_id,
          comment, glyph, arrows_json, highlights_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.id,
          input.gameId,
          input.ply,
          input.authorKind,
          input.authorSessionId,
          input.comment,
          input.glyph,
          JSON.stringify(input.arrows),
          JSON.stringify(input.highlights),
          input.now,
        ],
      )
      if (
        input.ply > 0 &&
        (input.evalCp !== undefined ||
          input.evalMate !== undefined ||
          input.classification !== undefined ||
          input.bestMoveUci !== undefined)
      ) {
        const move = this.db
          .query<MoveRow, [string, number]>("SELECT * FROM chess_moves WHERE game_id = ? AND ply = ?")
          .get(input.gameId, input.ply)
        if (move !== null) {
          this.db.run(
            `UPDATE chess_moves
             SET eval_cp = ?, eval_mate = ?, classification = ?, best_move_uci = ?
             WHERE game_id = ? AND ply = ?`,
            [
              input.evalCp !== undefined ? input.evalCp : move.eval_cp,
              input.evalMate !== undefined ? input.evalMate : move.eval_mate,
              input.classification !== undefined ? input.classification : move.classification,
              input.bestMoveUci !== undefined ? input.bestMoveUci : move.best_move_uci,
              input.gameId,
              input.ply,
            ],
          )
        }
      }
      this.db.run("UPDATE chess_games SET revision = revision + 1, updated_at = ? WHERE id = ?", [
        input.now,
        input.gameId,
      ])
      this.db.run("COMMIT")
    } catch (error) {
      if (this.db.inTransaction) this.db.run("ROLLBACK")
      throw error
    }
    const row = this.db.query<AnnotationRow, [string]>("SELECT * FROM chess_annotations WHERE id = ?").get(input.id)
    return row === null ? null : mapAnnotation(row)
  }

  queryHistory(options: HistoryQueryOptions = {}, thinkingIds: ReadonlySet<string> = new Set()): ChessHistoryResult {
    const buildWhere = (prefix: string) => {
      const clauses: Array<string> = []
      const params: Array<string | number> = []
      if (options.sessionId !== undefined && options.sessionId !== null) {
        clauses.push(`${prefix}session_id = ?`)
        params.push(options.sessionId)
      }
      if (options.mode !== undefined && options.mode !== null) {
        clauses.push(`${prefix}mode = ?`)
        params.push(options.mode)
      }
      if (options.status !== undefined && options.status !== null) {
        clauses.push(`${prefix}status = ?`)
        params.push(options.status)
      }
      if (options.opening !== undefined && options.opening !== null && options.opening.trim() !== "") {
        clauses.push(`(LOWER(COALESCE(${prefix}opening, '')) LIKE ? OR LOWER(COALESCE(${prefix}eco, '')) LIKE ?)`)
        const pattern = `%${options.opening.trim().toLowerCase()}%`
        params.push(pattern, pattern)
      }
      return {
        where: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
        params,
      }
    }
    const { where, params } = buildWhere("")
    const { where: moveJoinWhere } = buildWhere("g.")
    const limit = Math.max(1, Math.min(options.limit ?? 20, 100))
    const notableLimit = Math.max(1, Math.min(options.notableLimit ?? 25, 100))

    const rows = this.db
      .query<GameRow, Array<string | number>>(`SELECT * FROM chess_games ${where} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, limit)

    const games = rows.map((row) => ({
      ...mapGameSummary(row, thinkingIds.has(row.id)),
      ...(options.includePgn === true ? { pgn: row.pgn } : {}),
    }))

    const counts = this.db
      .query<
        {
          total: number
          completed: number
          active: number
          white_wins: number
          black_wins: number
          draws: number
          human_wins: number
          human_losses: number
          human_draws: number
        },
        Array<string | number>
      >(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
           SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
           SUM(CASE WHEN result = '1-0' THEN 1 ELSE 0 END) AS white_wins,
           SUM(CASE WHEN result = '0-1' THEN 1 ELSE 0 END) AS black_wins,
           SUM(CASE WHEN result = '1/2-1/2' THEN 1 ELSE 0 END) AS draws,
           SUM(CASE WHEN (json_extract(white_seat_json, '$.kind') = 'human' AND json_extract(black_seat_json, '$.kind') != 'human' AND result = '1-0')
                      OR (json_extract(black_seat_json, '$.kind') = 'human' AND json_extract(white_seat_json, '$.kind') != 'human' AND result = '0-1')
                    THEN 1 ELSE 0 END) AS human_wins,
           SUM(CASE WHEN (json_extract(white_seat_json, '$.kind') = 'human' AND json_extract(black_seat_json, '$.kind') != 'human' AND result = '0-1')
                      OR (json_extract(black_seat_json, '$.kind') = 'human' AND json_extract(white_seat_json, '$.kind') != 'human' AND result = '1-0')
                    THEN 1 ELSE 0 END) AS human_losses,
           SUM(CASE WHEN (json_extract(white_seat_json, '$.kind') = 'human' OR json_extract(black_seat_json, '$.kind') = 'human')
                     AND NOT (json_extract(white_seat_json, '$.kind') = 'human' AND json_extract(black_seat_json, '$.kind') = 'human')
                     AND result = '1/2-1/2'
                    THEN 1 ELSE 0 END) AS human_draws
         FROM chess_games ${where}`,
      )
      .get(...params)

    const modeRows = this.db
      .query<{ mode: string; n: number }, Array<string | number>>(
        `SELECT mode, COUNT(*) AS n FROM chess_games ${where} GROUP BY mode ORDER BY n DESC`,
      )
      .all(...params)
    const byMode: Record<string, number> = {}
    for (const row of modeRows) byMode[row.mode] = row.n

    const openingRows = this.db
      .query<{ opening: string; eco: string | null; n: number }, Array<string | number>>(
        `SELECT opening, MAX(eco) AS eco, COUNT(*) AS n
         FROM chess_games
         ${where ? `${where} AND` : "WHERE"} opening IS NOT NULL AND TRIM(opening) != ''
         GROUP BY opening
         ORDER BY n DESC, opening ASC
         LIMIT 10`,
      )
      .all(...params)

    const classRows = this.db
      .query<{ classification: string; n: number }, Array<string | number>>(
        `SELECT m.classification AS classification, COUNT(*) AS n
         FROM chess_moves m
         INNER JOIN chess_games g ON g.id = m.game_id
         ${moveJoinWhere ? `${moveJoinWhere} AND` : "WHERE"} m.classification IS NOT NULL
         GROUP BY m.classification
         ORDER BY n DESC`,
      )
      .all(...params)
    const classifications: Record<string, number> = {}
    for (const row of classRows) classifications[row.classification] = row.n

    const notableRows = this.db
      .query<
        {
          game_id: string
          game_title: string
          ply: number
          san: string
          uci: string
          classification: ChessMoveClassification | null
          eval_cp: number | null
          eval_mate: number | null
          best_move_uci: string | null
          comment: string | null
          glyph: ChessGlyph | null
          created_at: number
        },
        Array<string | number>
      >(
        `SELECT
           m.game_id,
           g.title AS game_title,
           m.ply,
           m.san,
           m.uci,
           m.classification,
           m.eval_cp,
           m.eval_mate,
           m.best_move_uci,
           (SELECT a.comment FROM chess_annotations a WHERE a.game_id = m.game_id AND a.ply = m.ply ORDER BY a.created_at DESC LIMIT 1) AS comment,
           (SELECT a.glyph FROM chess_annotations a WHERE a.game_id = m.game_id AND a.ply = m.ply ORDER BY a.created_at DESC LIMIT 1) AS glyph,
           m.created_at
         FROM chess_moves m
         INNER JOIN chess_games g ON g.id = m.game_id
         ${moveJoinWhere ? `${moveJoinWhere} AND` : "WHERE"} (
           m.classification IN ('blunder', 'mistake', 'inaccuracy', 'brilliant', 'great')
           OR EXISTS (SELECT 1 FROM chess_annotations a WHERE a.game_id = m.game_id AND a.ply = m.ply)
         )
         ORDER BY m.created_at DESC
         LIMIT ?`,
      )
      .all(...params, notableLimit)

    const notableMoves: ReadonlyArray<ChessHistoryAnnotatedMove> = notableRows.map((row) => ({
      gameId: row.game_id,
      gameTitle: row.game_title,
      ply: row.ply,
      san: row.san,
      uci: row.uci,
      classification: row.classification,
      evalCp: row.eval_cp,
      evalMate: row.eval_mate,
      bestMoveUci: row.best_move_uci,
      comment: row.comment,
      glyph: row.glyph,
      createdAt: row.created_at,
    }))

    return {
      games,
      stats: {
        totalGames: counts?.total ?? 0,
        completedGames: counts?.completed ?? 0,
        activeGames: counts?.active ?? 0,
        whiteWins: counts?.white_wins ?? 0,
        blackWins: counts?.black_wins ?? 0,
        draws: counts?.draws ?? 0,
        humanWins: counts?.human_wins ?? 0,
        humanLosses: counts?.human_losses ?? 0,
        humanDraws: counts?.human_draws ?? 0,
        byMode,
        classifications,
        topOpenings: openingRows.map((row) => ({ opening: row.opening, eco: row.eco, games: row.n })),
      },
      notableMoves,
    }
  }
}
