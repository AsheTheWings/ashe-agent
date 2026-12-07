import { randomUUID } from "node:crypto"
import { Chess } from "chess.js"
import {
  endChessSpan as endSpan,
  startChessSpan as startSpan,
  type ChessErrorClass as ErrorClass,
  type ChessOperationName,
} from "./signals.ts"
import {
  CHESS_GLYPHS,
  CHESS_MOVE_CLASSIFICATIONS,
  CHESS_OVERLAY_COLORS,
  DEFAULT_AUTO_PLY_BUDGET,
  DEFAULT_CHESS_FEN,
  SQUARE_PATTERN,
  UCI_MOVE_PATTERN,
  deriveGameMode,
  glyphForClassification,
  type ChessAnalysisResult,
  type ChessAnnotationRecord,
  type ChessArrow,
  type ChessAutoPausedReason,
  type ChessEngineConfig,
  type ChessEvalScore,
  type ChessGameDetail,
  type ChessGameMode,
  type ChessGameResult,
  type ChessGameStatus,
  type ChessGameSummary,
  type ChessGlyph,
  type ChessHighlight,
  type ChessHistoryResult,
  type ChessMoveClassification,
  type ChessSeat,
  type ChessSeatKind,
  type ChessSeats,
  type ChessSide,
  type ChessSnapshotRequest,
  type ChessTermination,
} from "../shared/types.ts"
import type { ChessAssetCatalogLoader } from "./assets.ts"
import { ChessSnapshotRenderer } from "./snapshot.ts"
import { StockfishError, type StockfishPool } from "./stockfish.ts"
import type { ChessStore, HistoryQueryOptions, InsertMoveInput } from "./store.ts"

export type ChessServiceErrorCode =
  | "invalid"
  | "not_found"
  | "conflict"
  | "wrong_seat"
  | "engine_unavailable"
  | "engine_busy"
  | "engine_timeout"
  | "engine_failed"
  | "unavailable"
  | "rate_limited"

export class ChessServiceError extends Error {
  constructor(
    readonly code: ChessServiceErrorCode,
    message: string,
  ) {
    super(message)
    this.name = "ChessServiceError"
  }
}

export type ChessBroadcastEvent = {
  readonly type: "web.chess.updated"
  readonly gameId: string
  readonly sessionId: string | null
  readonly revision: number
  readonly updatedAt: number
  readonly reason: string
}

export type ChessNotifyInput = {
  readonly sessionId: string
  readonly notificationId: string
  readonly heading: string
  readonly body: string
  readonly source: string
}

export type ChessStoreContentInput = {
  readonly sessionId: string
  readonly mediaType: string
  readonly filename?: string
  readonly bytes: Uint8Array
  readonly metadata?: Readonly<Record<string, unknown>>
}

export type ChessStoreContentResult = {
  readonly storedContentId: string
  readonly contentId: string
  readonly mediaType: string
  readonly byteLength: number
}

export type ChessServiceOptions = {
  readonly store: ChessStore
  readonly engine: StockfishPool
  readonly assets: ChessAssetCatalogLoader
  readonly now?: () => number
  readonly broadcast?: (event: ChessBroadcastEvent) => void
  readonly notifySession?: (
    input: ChessNotifyInput,
  ) => Promise<{ readonly inputId: string; readonly notificationId: string; readonly deduplicated: boolean }>
  readonly storeContent?: (input: ChessStoreContentInput) => Promise<ChessStoreContentResult>
  readonly openWindow?: (
    sessionId: string,
    target: {
      readonly kind: "builtin"
      readonly app: "chess"
      readonly ref: string
      readonly title: string
      readonly focus?: { readonly ply?: number }
    },
  ) => Promise<void>
}

export type CreateGameInput = {
  readonly title?: string
  readonly sessionId?: string | null
  readonly seats: ChessSeats
  readonly fen?: string
  readonly pgn?: string
  readonly autoBudget?: number
  readonly open?: boolean
}

export type PlayMoveInput = {
  readonly gameId: string
  readonly move: string
  readonly actorKind: ChessSeatKind
  readonly actorSessionId?: string | null
}

export type PlayMoveResult = {
  readonly game: ChessGameDetail
  readonly notificationWarning?: string
}

export type AnnotateInput = {
  readonly gameId: string
  readonly ply: number
  readonly authorKind: ChessSeatKind
  readonly authorSessionId?: string | null
  readonly comment: string
  readonly glyph?: ChessGlyph | null
  readonly arrows?: ReadonlyArray<ChessArrow>
  readonly highlights?: ReadonlyArray<ChessHighlight>
  readonly evalCp?: number | null
  readonly evalMate?: number | null
  readonly classification?: ChessMoveClassification | null
  readonly bestMoveUci?: string | null
}

export type RenderSnapshotResult = {
  readonly storedContentId: string
  readonly contentId: string
  readonly mediaType: "image/png"
  readonly byteLength: number
  readonly width: number
  readonly height: number
  readonly gameId: string | null
  readonly ply: number | null
  readonly markdown: string
}

const isAutonomousMode = (mode: ChessGameMode): boolean =>
  mode === "agent_vs_engine" || mode === "agent_vs_agent"

const seatForTurn = (seats: ChessSeats, turn: "w" | "b"): ChessSeat =>
  turn === "w" ? seats.white : seats.black

const sanitizeSeat = (seat: unknown, side: ChessSide): ChessSeat => {
  if (seat === null || typeof seat !== "object" || Array.isArray(seat)) {
    throw new ChessServiceError("invalid", `${side} seat must be an object`)
  }
  const obj = seat as Record<string, unknown>
  const kind = obj.kind
  const label = typeof obj.label === "string" && obj.label.trim() !== "" ? obj.label.trim().slice(0, 80) : undefined
  if (kind === "human") {
    return label === undefined ? { kind: "human" } : { kind: "human", label }
  }
  if (kind === "engine") {
    const rawEngine = obj.engine
    let engine: ChessEngineConfig | undefined = undefined
    if (rawEngine !== undefined && rawEngine !== null) {
      if (typeof rawEngine !== "object" || Array.isArray(rawEngine)) {
        throw new ChessServiceError("invalid", `${side} engine config must be an object`)
      }
      const eng = rawEngine as Record<string, unknown>
      const elo =
        typeof eng.elo === "number" && Number.isFinite(eng.elo) ? Math.round(eng.elo) : null
      const skillLevel =
        typeof eng.skillLevel === "number" && Number.isFinite(eng.skillLevel) ? Math.round(eng.skillLevel) : null
      const depth =
        typeof eng.depth === "number" && Number.isFinite(eng.depth) && eng.depth >= 1 ? Math.round(eng.depth) : null
      const moveTimeMs =
        typeof eng.moveTimeMs === "number" && Number.isFinite(eng.moveTimeMs) && eng.moveTimeMs >= 20
          ? Math.round(eng.moveTimeMs)
          : null
      engine = {
        ...(elo === null ? {} : { elo }),
        ...(skillLevel === null ? {} : { skillLevel }),
        ...(depth === null ? {} : { depth }),
        ...(moveTimeMs === null ? {} : { moveTimeMs }),
      }
    }
    return {
      kind: "engine",
      ...(label === undefined ? {} : { label }),
      ...(engine === undefined ? {} : { engine }),
    }
  }
  if (kind === "agent") {
    if (typeof obj.sessionId !== "string" || obj.sessionId.trim() === "") {
      throw new ChessServiceError("invalid", `${side} agent seat requires a non-empty sessionId`)
    }
    return {
      kind: "agent",
      sessionId: obj.sessionId.trim(),
      ...(label === undefined ? {} : { label }),
    }
  }
  throw new ChessServiceError("invalid", `${side} seat kind must be 'human', 'engine', or 'agent'`)
}

const sanitizeArrows = (raw: ReadonlyArray<ChessArrow> | undefined): ReadonlyArray<ChessArrow> => {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new ChessServiceError("invalid", "arrows must be an array")
  const out: Array<ChessArrow> = []
  for (const item of raw.slice(0, 24)) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new ChessServiceError("invalid", "each arrow must be an object with from and to squares")
    }
    const arrow = item as Record<string, unknown>
    if (typeof arrow.from !== "string" || typeof arrow.to !== "string" || !SQUARE_PATTERN.test(arrow.from) || !SQUARE_PATTERN.test(arrow.to)) {
      throw new ChessServiceError("invalid", `invalid arrow squares ${String(arrow.from)}->${String(arrow.to)}`)
    }
    const color: NonNullable<ChessArrow["color"]> =
      typeof arrow.color === "string" && (CHESS_OVERLAY_COLORS as ReadonlyArray<string>).includes(arrow.color)
        ? (arrow.color as NonNullable<ChessArrow["color"]>)
        : "green"
    out.push({ from: arrow.from, to: arrow.to, color })
  }
  return out
}

const sanitizeHighlights = (raw: ReadonlyArray<ChessHighlight> | undefined): ReadonlyArray<ChessHighlight> => {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new ChessServiceError("invalid", "highlights must be an array")
  const out: Array<ChessHighlight> = []
  for (const item of raw.slice(0, 32)) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new ChessServiceError("invalid", "each highlight must be an object with a square")
    }
    const hl = item as Record<string, unknown>
    if (typeof hl.square !== "string" || !SQUARE_PATTERN.test(hl.square)) {
      throw new ChessServiceError("invalid", `invalid highlight square ${String(hl.square)}`)
    }
    const color: NonNullable<ChessHighlight["color"]> =
      typeof hl.color === "string" && (CHESS_OVERLAY_COLORS as ReadonlyArray<string>).includes(hl.color)
        ? (hl.color as NonNullable<ChessHighlight["color"]>)
        : "amber"
    out.push({ square: hl.square, color })
  }
  return out
}

const sanitizeBadge = (
  raw: { readonly square: string; readonly glyph: ChessGlyph } | null | undefined,
): { readonly square: string; readonly glyph: ChessGlyph } | null => {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ChessServiceError("invalid", "badge must be an object with square and glyph")
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.square !== "string" || !SQUARE_PATTERN.test(obj.square)) {
    throw new ChessServiceError("invalid", `invalid badge square ${String(obj.square)}`)
  }
  if (typeof obj.glyph !== "string" || !(CHESS_GLYPHS as ReadonlyArray<string>).includes(obj.glyph)) {
    throw new ChessServiceError("invalid", `invalid badge glyph ${String(obj.glyph)}`)
  }
  return { square: obj.square, glyph: obj.glyph as ChessGlyph }
}

const parseAndReplayPgn = (
  gameId: string,
  pgn: string,
  now: number,
): {
  readonly initialFen: string
  readonly opening: string | null
  readonly eco: string | null
  readonly chess: Chess
  readonly moves: ReadonlyArray<InsertMoveInput>
} => {
  const parsed = new Chess()
  try {
    parsed.loadPgn(pgn)
  } catch (error) {
    throw new ChessServiceError(
      "invalid",
      `invalid PGN: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const headers = parsed.getHeaders()
  const initialFen =
    typeof headers.FEN === "string" && headers.FEN.trim() !== "" ? headers.FEN.trim() : DEFAULT_CHESS_FEN
  const opening =
    typeof headers.Opening === "string" && headers.Opening.trim() !== "" ? headers.Opening.trim().slice(0, 120) : null
  const eco =
    typeof headers.ECO === "string" && headers.ECO.trim() !== "" ? headers.ECO.trim().slice(0, 16) : null

  let replay: Chess
  const moves: Array<InsertMoveInput> = []
  try {
    replay = new Chess(initialFen)
    for (const [key, value] of Object.entries(headers)) {
      if (typeof value === "string" && value.trim() !== "" && key !== "FEN" && key !== "SetUp") {
        replay.setHeader(key, value)
      }
    }
    parsed.history({ verbose: true }).forEach((entry, idx) => {
      const applied = replay.move(
        entry.promotion === undefined
          ? { from: entry.from, to: entry.to }
          : { from: entry.from, to: entry.to, promotion: entry.promotion },
      )
      moves.push({
        gameId,
        ply: idx + 1,
        san: applied.san,
        uci: `${applied.from}${applied.to}${applied.promotion ?? ""}`,
        fromSquare: applied.from,
        toSquare: applied.to,
        promotion: applied.promotion ?? null,
        fenAfter: replay.fen(),
        actorKind: "human",
        actorSessionId: null,
        createdAt: now,
      })
    })
  } catch (error) {
    throw new ChessServiceError(
      "invalid",
      `invalid PGN position or move sequence: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return { initialFen, opening, eco, chess: replay, moves }
}

const evaluateBoardOutcome = (
  chess: Chess,
): { readonly status: ChessGameStatus; readonly result: ChessGameResult; readonly termination: ChessTermination } => {
  if (chess.isCheckmate()) {
    return {
      status: "completed",
      result: chess.turn() === "w" ? "0-1" : "1-0",
      termination: "checkmate",
    }
  }
  if (chess.isStalemate()) {
    return { status: "completed", result: "1/2-1/2", termination: "stalemate" }
  }
  if (chess.isThreefoldRepetition()) {
    return { status: "completed", result: "1/2-1/2", termination: "draw_repetition" }
  }
  if (chess.isInsufficientMaterial()) {
    return { status: "completed", result: "1/2-1/2", termination: "draw_insufficient" }
  }
  if (chess.isDrawByFiftyMoves() || chess.isDraw()) {
    return { status: "completed", result: "1/2-1/2", termination: "draw_fifty_move" }
  }
  return { status: "active", result: "*", termination: null }
}

const replayGameToChess = (game: ChessGameDetail, resultOverride?: ChessGameResult): Chess => {
  const chess = new Chess(game.initialFen)
  if (game.opening !== null && game.opening.trim() !== "") {
    chess.setHeader("Opening", game.opening)
  }
  if (game.eco !== null && game.eco.trim() !== "") {
    chess.setHeader("ECO", game.eco)
  }
  const result = resultOverride ?? game.result
  if (result !== "*") {
    chess.setHeader("Result", result)
  }
  for (const move of game.moves) {
    const promotion = move.promotion ?? undefined
    chess.move(promotion === undefined ? { from: move.fromSquare, to: move.toSquare } : { from: move.fromSquare, to: move.toSquare, promotion })
  }
  return chess
}

const applyMoveString = (chess: Chess, rawMove: string) => {
  const trimmed = rawMove.trim()
  if (trimmed === "") {
    throw new ChessServiceError("invalid", "move must be a non-empty SAN or UCI string")
  }
  try {
    if (UCI_MOVE_PATTERN.test(trimmed)) {
      const from = trimmed.slice(0, 2)
      const to = trimmed.slice(2, 4)
      const promotion = trimmed.length === 5 ? trimmed[4] : undefined
      const applied = chess.move(promotion === undefined ? { from, to } : { from, to, promotion })
      if (applied !== null) return applied
    }
    const applied = chess.move(trimmed)
    if (applied === null) throw new ChessServiceError("invalid", `illegal move: ${trimmed}`)
    return applied
  } catch (error) {
    if (error instanceof ChessServiceError) throw error
    throw new ChessServiceError("invalid", `illegal move ${JSON.stringify(trimmed)}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const classifyNotifyFailure = (error: unknown): { readonly reason: "rate_limited" | "harness_disconnected"; readonly message: string } => {
  const message = error instanceof Error ? error.message : String(error)
  const lower = message.toLowerCase()
  if (lower.includes("rate") || lower.includes("conflict") || lower.includes("too many") || lower.includes("429")) {
    return { reason: "rate_limited", message }
  }
  return { reason: "harness_disconnected", message }
}

const mapErrorToTelemetry = (
  error: unknown,
): {
  readonly outcome: "invalid" | "not_found" | "conflict" | "unavailable" | "rate_limited" | "failed"
  readonly errorClass: ErrorClass
} => {
  if (error instanceof StockfishError) {
    if (error.code === "engine_unavailable") return { outcome: "unavailable", errorClass: "engine_unavailable" }
    if (error.code === "engine_busy") return { outcome: "conflict", errorClass: "engine_busy" }
    if (error.code === "engine_timeout") return { outcome: "failed", errorClass: "engine_timeout" }
    if (error.code === "canceled") return { outcome: "failed", errorClass: "canceled" }
    if (error.code === "invalid") return { outcome: "invalid", errorClass: "invalid_input" }
    return { outcome: "failed", errorClass: "engine_failed" }
  }
  if (error instanceof ChessServiceError) {
    switch (error.code) {
      case "not_found":
        return { outcome: "not_found", errorClass: "chess_not_found" }
      case "wrong_seat":
        return { outcome: "conflict", errorClass: "chess_wrong_seat" }
      case "conflict":
        return { outcome: "conflict", errorClass: "chess_invalid_state" }
      case "invalid":
        return { outcome: "invalid", errorClass: "chess_invalid_move" }
      case "engine_unavailable":
        return { outcome: "unavailable", errorClass: "engine_unavailable" }
      case "engine_busy":
        return { outcome: "conflict", errorClass: "engine_busy" }
      case "engine_timeout":
        return { outcome: "failed", errorClass: "engine_timeout" }
      case "engine_failed":
        return { outcome: "failed", errorClass: "engine_failed" }
      case "unavailable":
        return { outcome: "unavailable", errorClass: "client_tool_unavailable" }
      case "rate_limited":
        return { outcome: "rate_limited", errorClass: "conflict" }
    }
  }
  return { outcome: "failed", errorClass: "internal" }
}

const mapStockfishError = (error: unknown): ChessServiceError => {
  if (error instanceof ChessServiceError) return error
  if (error instanceof StockfishError) {
    if (error.code === "engine_unavailable") return new ChessServiceError("engine_unavailable", error.message)
    if (error.code === "engine_busy") return new ChessServiceError("engine_busy", error.message)
    if (error.code === "engine_timeout") return new ChessServiceError("engine_timeout", error.message)
    if (error.code === "invalid") return new ChessServiceError("invalid", error.message)
    return new ChessServiceError("engine_failed", error.message)
  }
  return new ChessServiceError("engine_failed", error instanceof Error ? error.message : String(error))
}

/**
 * Authoritative multi-seat Chess service backed by `chess.js`, `chess.sqlite`,
 * bounded native `StockfishPool`, `pngjs` snapshots, and Harness `session.notify`.
 */
export class ChessService {
  private readonly now: () => number
  private readonly renderer: ChessSnapshotRenderer
  private readonly locks = new Map<string, Promise<unknown>>()
  private readonly engineControllers = new Map<string, AbortController>()
  private readonly enginePromises = new Map<string, Promise<void>>()

  constructor(private readonly options: ChessServiceOptions) {
    this.now = options.now ?? Date.now
    this.renderer = new ChessSnapshotRenderer(options.assets)
  }

  private async tracedOp<T>(operation: ChessOperationName, work: () => Promise<T>): Promise<T> {
    const span = startSpan("ashe_agent.chess.operation", { "ashe_agent.chess.operation": operation })
    try {
      const result = await work()
      endSpan(span, { "ashe_agent.chess.outcome": "ok" })
      return result
    } catch (error) {
      const mapped = mapErrorToTelemetry(error)
      endSpan(span, { "ashe_agent.chess.outcome": mapped.outcome }, mapped.errorClass)
      throw error
    }
  }

  private withGameLock<T>(gameId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(gameId) ?? Promise.resolve()
    const next = prev.then(fn)
    const tracked = next
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.locks.get(gameId) === tracked) this.locks.delete(gameId)
      })
    this.locks.set(gameId, tracked)
    return next
  }

  private cancelInFlightEngine(gameId: string) {
    const controller = this.engineControllers.get(gameId)
    if (controller !== undefined) {
      this.engineControllers.delete(gameId)
      controller.abort()
    }
  }

  private emitUpdated(game: ChessGameSummary, reason: string) {
    this.options.broadcast?.({
      type: "web.chess.updated",
      gameId: game.id,
      sessionId: game.sessionId,
      revision: game.revision,
      updatedAt: game.updatedAt,
      reason,
    })
  }

  /** Waits for any background engine reply on `gameId` to settle (useful for tests & clean shutdown). */
  async waitForEngine(gameId: string): Promise<void> {
    const pending = this.enginePromises.get(gameId)
    if (pending !== undefined) await pending.catch(() => {})
  }

  stop(): void {
    for (const controller of this.engineControllers.values()) {
      controller.abort()
    }
    this.engineControllers.clear()
    this.options.engine.stop()
  }

  listGames(options: { readonly sessionId?: string | null; readonly limit?: number } = {}): ReadonlyArray<ChessGameSummary> {
    return this.options.store.listGames(options, new Set(this.engineControllers.keys()))
  }

  getGame(gameId: string): ChessGameDetail {
    const game = this.options.store.getGame(gameId, this.engineControllers.has(gameId))
    if (game === null) throw new ChessServiceError("not_found", `chess game ${gameId} not found`)
    return game
  }

  async createGame(input: CreateGameInput): Promise<ChessGameDetail> {
    return await this.tracedOp("create_game", async () => {
      const white = sanitizeSeat(input.seats.white, "white")
      const black = sanitizeSeat(input.seats.black, "black")
      const seats: ChessSeats = { white, black }
      const mode = deriveGameMode(seats)
      if (mode === null) {
        throw new ChessServiceError("invalid", "engine vs engine games are not allowed")
      }
      const autoBudget =
        input.autoBudget !== undefined && Number.isInteger(input.autoBudget) && input.autoBudget >= 1
          ? Math.min(input.autoBudget, 200)
          : DEFAULT_AUTO_PLY_BUDGET

      let initialFen: string = DEFAULT_CHESS_FEN
      let opening: string | null = null
      let eco: string | null = null
      let chess = new Chess()
      let initialMoves: ReadonlyArray<InsertMoveInput> = []
      const now = this.now()
      const gameId = `chess_${randomUUID().replace(/-/g, "").slice(0, 16)}`

      if (input.pgn !== undefined && input.pgn.trim() !== "") {
        const parsed = parseAndReplayPgn(gameId, input.pgn, now)
        initialFen = parsed.initialFen
        opening = parsed.opening
        eco = parsed.eco
        chess = parsed.chess
        initialMoves = parsed.moves
      } else if (input.fen !== undefined && input.fen.trim() !== "") {
        try {
          chess = new Chess(input.fen.trim())
          initialFen = chess.fen()
        } catch (error) {
          throw new ChessServiceError(
            "invalid",
            `invalid FEN: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }

      const outcome = evaluateBoardOutcome(chess)
      const sessionId =
        input.sessionId !== undefined
          ? input.sessionId
          : white.kind === "agent"
            ? white.sessionId
            : black.kind === "agent"
              ? black.sessionId
              : null
      const defaultTitle = `Chess: ${white.label ?? white.kind} vs ${black.label ?? black.kind}`
      const title =
        typeof input.title === "string" && input.title.trim() !== ""
          ? input.title.trim().slice(0, 120)
          : defaultTitle

      const created = this.options.store.createGame(
        {
          id: gameId,
          title,
          sessionId,
          mode,
          seats,
          initialFen,
          currentFen: chess.fen(),
          pgn: chess.pgn(),
          turn: chess.turn(),
          ply: initialMoves.length,
          inCheck: chess.inCheck(),
          status: outcome.status,
          result: outcome.result,
          termination: outcome.termination,
          opening,
          eco,
          autoBudget,
          autoPliesUsed: 0,
          autoPaused: false,
          autoPausedReason: null,
          now,
        },
        initialMoves,
      )
      this.emitUpdated(created, "created")

      if (input.open !== false && sessionId !== null && this.options.openWindow !== undefined) {
        await this.options
          .openWindow(sessionId, {
            kind: "builtin",
            app: "chess",
            ref: created.id,
            title: created.title,
          })
          .catch(() => {})
      }

      if (created.status === "active") {
        await this.scheduleNextActor(created, { allowAutoAdvance: true })
      }
      return this.getGame(created.id)
    })
  }

  private commitLockedMove(
    current: ChessGameDetail,
    move: string,
    actorKind: ChessSeatKind,
    actorSessionId: string | null,
  ): ChessGameDetail | null {
    const chess = replayGameToChess(current)
    const applied = applyMoveString(chess, move)
    const outcome = evaluateBoardOutcome(chess)
    const now = this.now()
    const nextPly = current.ply + 1
    const nextAutoUsed =
      isAutonomousMode(current.mode) && actorKind !== "human"
        ? current.autoPliesUsed + 1
        : current.autoPliesUsed
    const budgetReached =
      isAutonomousMode(current.mode) &&
      outcome.status === "active" &&
      !current.autoPaused &&
      nextAutoUsed >= current.autoBudget

    return this.options.store.appendMove(
      {
        id: current.id,
        expectedRevision: current.revision,
        currentFen: chess.fen(),
        pgn: chess.pgn(),
        turn: chess.turn(),
        ply: nextPly,
        inCheck: chess.inCheck(),
        status: outcome.status,
        result: outcome.result,
        termination: outcome.termination,
        autoPliesUsed: nextAutoUsed,
        ...(budgetReached ? { autoPaused: true, autoPausedReason: "budget_exhausted" as const } : {}),
        updatedAt: now,
      },
      {
        gameId: current.id,
        ply: nextPly,
        san: applied.san,
        uci: `${applied.from}${applied.to}${applied.promotion ?? ""}`,
        fromSquare: applied.from,
        toSquare: applied.to,
        promotion: applied.promotion ?? null,
        fenAfter: chess.fen(),
        actorKind,
        actorSessionId,
        createdAt: now,
      },
    )
  }

  async playMove(input: PlayMoveInput): Promise<PlayMoveResult> {
    return await this.tracedOp("play_move", async () => {
      let notificationWarning: string | undefined
      const updated = await this.withGameLock(input.gameId, async () => {
        const current = this.options.store.getGame(input.gameId)
        if (current === null) throw new ChessServiceError("not_found", `chess game ${input.gameId} not found`)
        if (current.status !== "active") {
          throw new ChessServiceError("conflict", `chess game ${input.gameId} is already completed (${current.result})`)
        }
        const activeSeat = seatForTurn(current.seats, current.turn)
        if (activeSeat.kind !== input.actorKind) {
          throw new ChessServiceError(
            "wrong_seat",
            `it is ${current.turn === "w" ? "White" : "Black"}'s turn (${activeSeat.kind}), not ${input.actorKind}`,
          )
        }
        if (activeSeat.kind === "agent" && activeSeat.sessionId !== input.actorSessionId) {
          throw new ChessServiceError(
            "wrong_seat",
            `session ${String(input.actorSessionId ?? "none")} is not seated on ${current.turn === "w" ? "White" : "Black"}`,
          )
        }

        const saved = this.commitLockedMove(current, input.move, input.actorKind, input.actorSessionId ?? null)
        if (saved === null) {
          throw new ChessServiceError("conflict", "concurrent game modification; retry")
        }
        this.emitUpdated(saved, "move")
        return saved
      })

      if (updated.status === "active") {
        const warning = await this.scheduleNextActor(updated, {
          allowAutoAdvance: !updated.autoPaused,
        })
        if (warning !== undefined) notificationWarning = warning
      }

      const fresh = this.getGame(updated.id)
      return notificationWarning === undefined ? { game: fresh } : { game: fresh, notificationWarning }
    })
  }

  async resign(gameId: string, side?: ChessSide): Promise<ChessGameDetail> {
    return await this.tracedOp("resign", async () => {
      return await this.withGameLock(gameId, async () => {
        this.cancelInFlightEngine(gameId)
        const current = this.options.store.getGame(gameId)
        if (current === null) throw new ChessServiceError("not_found", `chess game ${gameId} not found`)
        if (current.status !== "active") {
          throw new ChessServiceError("conflict", `chess game ${gameId} is already completed`)
        }
        const resigningSide: ChessSide =
          side ??
          (current.seats.white.kind === "human" && current.seats.black.kind !== "human"
            ? "white"
            : current.seats.black.kind === "human" && current.seats.white.kind !== "human"
              ? "black"
              : current.turn === "w"
                ? "white"
                : "black")
        const result: ChessGameResult = resigningSide === "white" ? "0-1" : "1-0"
        const pgn = replayGameToChess(current, result).pgn()
        const updated = this.options.store.updateGameControl({
          id: gameId,
          status: "completed",
          result,
          termination: "resignation",
          pgn,
          autoPaused: true,
          autoPausedReason: null,
          updatedAt: this.now(),
        })
        if (updated === null) throw new ChessServiceError("not_found", `chess game ${gameId} not found`)
        this.emitUpdated(updated, "resign")
        return updated
      })
    })
  }

  async draw(gameId: string): Promise<ChessGameDetail> {
    return await this.tracedOp("draw", async () => {
      return await this.withGameLock(gameId, async () => {
        this.cancelInFlightEngine(gameId)
        const current = this.options.store.getGame(gameId)
        if (current === null) throw new ChessServiceError("not_found", `chess game ${gameId} not found`)
        if (current.status !== "active") {
          throw new ChessServiceError("conflict", `chess game ${gameId} is already completed`)
        }
        const pgn = replayGameToChess(current, "1/2-1/2").pgn()
        const updated = this.options.store.updateGameControl({
          id: gameId,
          status: "completed",
          result: "1/2-1/2",
          termination: "draw_agreement",
          pgn,
          autoPaused: true,
          autoPausedReason: null,
          updatedAt: this.now(),
        })
        if (updated === null) throw new ChessServiceError("not_found", `chess game ${gameId} not found`)
        this.emitUpdated(updated, "draw")
        return updated
      })
    })
  }

  async takeback(gameId: string, requestedPlies?: number): Promise<ChessGameDetail> {
    return await this.tracedOp("takeback", async () => {
      const updated = await this.withGameLock(gameId, async () => {
        this.cancelInFlightEngine(gameId)
        const current = this.options.store.getGame(gameId)
        if (current === null) throw new ChessServiceError("not_found", `chess game ${gameId} not found`)
        if (current.ply === 0) {
          throw new ChessServiceError("conflict", "no moves to take back")
        }
        let pliesToUndo: number
        if (requestedPlies !== undefined && Number.isInteger(requestedPlies) && requestedPlies >= 1) {
          pliesToUndo = Math.min(requestedPlies, current.ply)
        } else if (
          current.mode === "human_vs_engine" &&
          seatForTurn(current.seats, current.turn).kind === "human" &&
          current.ply >= 2
        ) {
          pliesToUndo = 2
        } else {
          pliesToUndo = 1
        }

        const keepPly = Math.max(0, current.ply - pliesToUndo)
        const chess = new Chess(current.initialFen)
        if (current.opening !== null && current.opening.trim() !== "") chess.setHeader("Opening", current.opening)
        if (current.eco !== null && current.eco.trim() !== "") chess.setHeader("ECO", current.eco)
        for (const move of current.moves.slice(0, keepPly)) {
          const promotion = move.promotion ?? undefined
          chess.move(
            promotion === undefined
              ? { from: move.fromSquare, to: move.toSquare }
              : { from: move.fromSquare, to: move.toSquare, promotion },
          )
        }
        const outcome = evaluateBoardOutcome(chess)
        const next = this.options.store.truncateMovesAfterPly(
          {
            id: gameId,
            currentFen: chess.fen(),
            pgn: chess.pgn(),
            turn: chess.turn(),
            ply: keepPly,
            inCheck: chess.inCheck(),
            status: outcome.status,
            result: outcome.result,
            termination: outcome.termination,
            autoPaused: isAutonomousMode(current.mode) ? true : false,
            autoPausedReason: isAutonomousMode(current.mode) ? "manual" : null,
            stepSeq: current.stepSeq + 1,
            updatedAt: this.now(),
          },
          keepPly,
        )
        if (next === null) throw new ChessServiceError("not_found", `chess game ${gameId} not found`)
        this.emitUpdated(next, "takeback")
        return next
      })
      if (
        updated.status === "active" &&
        !isAutonomousMode(updated.mode) &&
        seatForTurn(updated.seats, updated.turn).kind === "engine"
      ) {
        await this.scheduleNextActor(updated, { allowAutoAdvance: false })
        return this.getGame(gameId)
      }
      return updated
    })
  }

  async importFen(gameId: string, fen: string): Promise<ChessGameDetail> {
    return await this.tracedOp("import_fen", async () => {
      const updated = await this.withGameLock(gameId, async () => {
        this.cancelInFlightEngine(gameId)
        const current = this.options.store.getGame(gameId)
        if (current === null) throw new ChessServiceError("not_found", `chess game ${gameId} not found`)
        let chess: Chess
        try {
          chess = new Chess(fen.trim())
        } catch (error) {
          throw new ChessServiceError("invalid", `invalid FEN: ${error instanceof Error ? error.message : String(error)}`)
        }
        const outcome = evaluateBoardOutcome(chess)
        const next = this.options.store.replacePositionAndMoves(
          {
            id: gameId,
            initialFen: chess.fen(),
            currentFen: chess.fen(),
            pgn: chess.pgn(),
            turn: chess.turn(),
            ply: 0,
            inCheck: chess.inCheck(),
            status: outcome.status,
            result: outcome.result,
            termination: outcome.termination,
            opening: null,
            eco: null,
            autoPliesUsed: 0,
            autoPaused: isAutonomousMode(current.mode),
            autoPausedReason: isAutonomousMode(current.mode) ? "manual" : null,
            stepSeq: current.stepSeq + 1,
            updatedAt: this.now(),
          },
          [],
          { truncateAnnotationsAfterPly: 0 },
        )
        if (next === null) throw new ChessServiceError("not_found", `chess game ${gameId} not found`)
        this.emitUpdated(next, "import_fen")
        return next
      })
      if (
        updated.status === "active" &&
        !isAutonomousMode(updated.mode) &&
        seatForTurn(updated.seats, updated.turn).kind === "engine"
      ) {
        await this.scheduleNextActor(updated, { allowAutoAdvance: false })
        return this.getGame(gameId)
      }
      return updated
    })
  }

  async importPgn(gameId: string, pgn: string): Promise<ChessGameDetail> {
    return await this.tracedOp("import_pgn", async () => {
      const updated = await this.withGameLock(gameId, async () => {
        this.cancelInFlightEngine(gameId)
        const current = this.options.store.getGame(gameId)
        if (current === null) throw new ChessServiceError("not_found", `chess game ${gameId} not found`)
        const now = this.now()
        const parsed = parseAndReplayPgn(gameId, pgn, now)
        const outcome = evaluateBoardOutcome(parsed.chess)
        const next = this.options.store.replacePositionAndMoves(
          {
            id: gameId,
            initialFen: parsed.initialFen,
            currentFen: parsed.chess.fen(),
            pgn: parsed.chess.pgn(),
            turn: parsed.chess.turn(),
            ply: parsed.moves.length,
            inCheck: parsed.chess.inCheck(),
            status: outcome.status,
            result: outcome.result,
            termination: outcome.termination,
            opening: parsed.opening,
            eco: parsed.eco,
            autoPliesUsed: 0,
            autoPaused: isAutonomousMode(current.mode),
            autoPausedReason: isAutonomousMode(current.mode) ? "manual" : null,
            stepSeq: current.stepSeq + 1,
            updatedAt: now,
          },
          parsed.moves,
          { truncateAnnotationsAfterPly: parsed.moves.length },
        )
        if (next === null) throw new ChessServiceError("not_found", `chess game ${gameId} not found`)
        this.emitUpdated(next, "import_pgn")
        return next
      })
      if (
        updated.status === "active" &&
        !isAutonomousMode(updated.mode) &&
        seatForTurn(updated.seats, updated.turn).kind === "engine"
      ) {
        await this.scheduleNextActor(updated, { allowAutoAdvance: false })
        return this.getGame(gameId)
      }
      return updated
    })
  }

  async pause(gameId: string): Promise<ChessGameDetail> {
    return await this.tracedOp("pause", async () => {
      return await this.withGameLock(gameId, async () => {
        this.cancelInFlightEngine(gameId)
        const current = this.options.store.getGame(gameId)
        if (current === null) throw new ChessServiceError("not_found", `chess game ${gameId} not found`)
        const updated = this.options.store.updateGameControl({
          id: gameId,
          autoPaused: true,
          autoPausedReason: "manual",
          updatedAt: this.now(),
        })
        if (updated === null) throw new ChessServiceError("not_found", `chess game ${gameId} not found`)
        this.emitUpdated(updated, "pause")
        return updated
      })
    })
  }

  async resume(gameId: string, options: { readonly resetBudget?: boolean; readonly autoBudget?: number } = {}): Promise<ChessGameDetail> {
    return await this.tracedOp("resume", async () => {
      const updated = await this.withGameLock(gameId, async () => {
        const current = this.options.store.getGame(gameId)
        if (current === null) throw new ChessServiceError("not_found", `chess game ${gameId} not found`)
        const nextBudget =
          options.autoBudget !== undefined && Number.isInteger(options.autoBudget) && options.autoBudget >= 1
            ? Math.min(options.autoBudget, 200)
            : current.autoBudget
        const resetUsed =
          options.resetBudget === true || current.autoPausedReason === "budget_exhausted" || current.autoPliesUsed >= nextBudget
        const saved = this.options.store.updateGameControl({
          id: gameId,
          autoBudget: nextBudget,
          autoPliesUsed: resetUsed ? 0 : current.autoPliesUsed,
          autoPaused: false,
          autoPausedReason: null,
          stepSeq: current.stepSeq + 1,
          updatedAt: this.now(),
        })
        if (saved === null) throw new ChessServiceError("not_found", `chess game ${gameId} not found`)
        this.emitUpdated(saved, "resume")
        return saved
      })

      if (updated.status === "active") {
        await this.scheduleNextActor(updated, { allowAutoAdvance: true })
      }
      return this.getGame(gameId)
    })
  }

  async step(gameId: string): Promise<ChessGameDetail> {
    return await this.tracedOp("step", async () => {
      const updated = await this.withGameLock(gameId, async () => {
        const current = this.options.store.getGame(gameId)
        if (current === null) throw new ChessServiceError("not_found", `chess game ${gameId} not found`)
        if (current.status !== "active") {
          throw new ChessServiceError("conflict", `chess game ${gameId} is already completed`)
        }
        const saved = this.options.store.updateGameControl({
          id: gameId,
          autoPaused: true,
          autoPausedReason: current.autoPausedReason ?? "manual",
          stepSeq: current.stepSeq + 1,
          updatedAt: this.now(),
        })
        if (saved === null) throw new ChessServiceError("not_found", `chess game ${gameId} not found`)
        this.emitUpdated(saved, "step")
        return saved
      })

      await this.scheduleNextActor(updated, { allowAutoAdvance: true, singleStep: true })
      return this.getGame(gameId)
    })
  }

  async analyze(input: {
    readonly gameId?: string
    readonly ply?: number
    readonly fen?: string
    readonly depth?: number | null
    readonly moveTimeMs?: number | null
    readonly multiPv?: number | null
    readonly recordEval?: boolean
    readonly signal?: AbortSignal
  }): Promise<ChessAnalysisResult> {
    return await this.tracedOp("analyze", async () => {
      let targetFen: string
      let targetGameId: string | null = null
      let targetPly: number | null = null
      let targetMoveId: number | null = null

      if (input.gameId !== undefined) {
        const game = this.getGame(input.gameId)
        targetGameId = game.id
        targetPly = input.ply ?? game.ply
        if (!Number.isInteger(targetPly) || targetPly < 0 || targetPly > game.ply) {
          throw new ChessServiceError("invalid", `ply ${targetPly} is out of range 0..${game.ply}`)
        }
        if (targetPly === 0) {
          targetFen = game.initialFen
        } else {
          const move = game.moves[targetPly - 1]!
          targetFen = move.fenAfter
          targetMoveId = move.id
        }
      } else if (input.fen !== undefined) {
        targetFen = input.fen
      } else {
        throw new ChessServiceError("invalid", "either gameId or fen is required for analysis")
      }

      let analysis: ChessAnalysisResult
      try {
        analysis = await this.options.engine.search({
          fen: targetFen,
          operation: "analyze",
          ...(input.depth === undefined ? {} : { depth: input.depth }),
          ...(input.moveTimeMs === undefined ? {} : { moveTimeMs: input.moveTimeMs }),
          ...(input.multiPv === undefined ? {} : { multiPv: input.multiPv }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
      } catch (error) {
        throw mapStockfishError(error)
      }

      if (input.recordEval !== false && targetGameId !== null && targetPly !== null && targetPly > 0) {
        const top = analysis.lines[0]
        if (top !== undefined) {
          const gid = targetGameId
          const ply = targetPly
          await this.withGameLock(gid, async () => {
            const updated = this.options.store.updateMoveEval({
              gameId: gid,
              ply,
              expectedFenAfter: targetFen,
              ...(targetMoveId === null ? {} : { expectedMoveId: targetMoveId }),
              evalCp: top.score.type === "cp" ? top.score.value : null,
              evalMate: top.score.type === "mate" ? top.score.value : null,
              bestMoveUci: analysis.bestMoveUci,
              updatedAt: this.now(),
            })
            if (updated) {
              const summary = this.options.store.getGameSummary(gid, this.engineControllers.has(gid))
              if (summary !== null) this.emitUpdated(summary, "analyze")
            }
          })
        }
      }

      return analysis
    })
  }

  async hint(gameId: string, options: { readonly depth?: number | null; readonly moveTimeMs?: number | null; readonly signal?: AbortSignal } = {}): Promise<ChessAnalysisResult> {
    return await this.tracedOp("hint", async () => {
      const game = this.getGame(gameId)
      if (game.status !== "active") {
        throw new ChessServiceError("conflict", `chess game ${gameId} is already completed`)
      }
      try {
        return await this.options.engine.search({
          fen: game.currentFen,
          operation: "bestmove",
          multiPv: 1,
          ...(options.depth === undefined ? {} : { depth: options.depth }),
          ...(options.moveTimeMs === undefined ? {} : { moveTimeMs: options.moveTimeMs }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        })
      } catch (error) {
        throw mapStockfishError(error)
      }
    })
  }

  async annotate(input: AnnotateInput): Promise<ChessAnnotationRecord> {
    return await this.tracedOp("annotate", async () => {
      const comment = input.comment.trim()
      if (comment.length > 4_000) {
        throw new ChessServiceError("invalid", "annotation comment exceeds 4000 characters")
      }
      const glyph =
        input.glyph !== undefined && input.glyph !== null
          ? (CHESS_GLYPHS as ReadonlyArray<string>).includes(input.glyph)
            ? input.glyph
            : (() => {
                throw new ChessServiceError("invalid", `invalid glyph ${String(input.glyph)}`)
              })()
          : null
      const classification =
        input.classification !== undefined && input.classification !== null
          ? (CHESS_MOVE_CLASSIFICATIONS as ReadonlyArray<string>).includes(input.classification)
            ? input.classification
            : (() => {
                throw new ChessServiceError("invalid", `invalid classification ${String(input.classification)}`)
              })()
          : undefined
      const arrows = sanitizeArrows(input.arrows)
      const highlights = sanitizeHighlights(input.highlights)
      if (input.evalCp !== undefined && input.evalCp !== null && !Number.isInteger(input.evalCp)) {
        throw new ChessServiceError("invalid", "evalCp must be an integer")
      }
      if (input.evalMate !== undefined && input.evalMate !== null && !Number.isInteger(input.evalMate)) {
        throw new ChessServiceError("invalid", "evalMate must be an integer")
      }
      if (
        input.bestMoveUci !== undefined &&
        input.bestMoveUci !== null &&
        (typeof input.bestMoveUci !== "string" || !UCI_MOVE_PATTERN.test(input.bestMoveUci))
      ) {
        throw new ChessServiceError("invalid", `invalid bestMoveUci ${String(input.bestMoveUci)}`)
      }
      return await this.withGameLock(input.gameId, async () => {
        const game = this.getGame(input.gameId)
        if (!Number.isInteger(input.ply) || input.ply < 0 || input.ply > game.ply) {
          throw new ChessServiceError("invalid", `ply ${input.ply} is out of range 0..${game.ply}`)
        }
        const record = this.options.store.addAnnotation({
          id: `ann_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
          gameId: input.gameId,
          ply: input.ply,
          authorKind: input.authorKind,
          authorSessionId: input.authorSessionId ?? null,
          comment,
          glyph,
          arrows,
          highlights,
          ...(input.evalCp === undefined ? {} : { evalCp: input.evalCp }),
          ...(input.evalMate === undefined ? {} : { evalMate: input.evalMate }),
          ...(classification === undefined ? {} : { classification }),
          ...(input.bestMoveUci === undefined ? {} : { bestMoveUci: input.bestMoveUci }),
          now: this.now(),
        })
        if (record === null) throw new ChessServiceError("not_found", `chess game ${input.gameId} not found`)
        const summary = this.options.store.getGameSummary(input.gameId, this.engineControllers.has(input.gameId))
        if (summary !== null) this.emitUpdated(summary, "annotate")
        return record
      })
    })
  }

  async renderSnapshot(
    sessionId: string,
    request: ChessSnapshotRequest & { readonly alt?: string; readonly signal?: AbortSignal },
  ): Promise<RenderSnapshotResult> {
    return await this.tracedOp("render_snapshot", async () => {
      if (this.options.storeContent === undefined) {
        throw new ChessServiceError("unavailable", "content.store is not configured on this web backend")
      }

      let fen: string
      let game: ChessGameDetail | null = null
      let resolvedPly: number | null = null
      let lastMove = request.lastMove ?? null
      let arrows = sanitizeArrows(request.arrows)
      let highlights = sanitizeHighlights(request.highlights)
      let badge = sanitizeBadge(request.badge)
      let evalScore: ChessEvalScore | null = request.evalScore ?? null

      if (request.gameId !== undefined) {
        game = this.getGame(request.gameId)
        resolvedPly = request.ply ?? game.ply
        if (!Number.isInteger(resolvedPly) || resolvedPly < 0 || resolvedPly > game.ply) {
          throw new ChessServiceError("invalid", `ply ${resolvedPly} is out of range 0..${game.ply}`)
        }
        fen = resolvedPly === 0 ? game.initialFen : game.moves[resolvedPly - 1]!.fenAfter
        if (lastMove === null && resolvedPly > 0) {
          const mv = game.moves[resolvedPly - 1]!
          lastMove = { from: mv.fromSquare, to: mv.toSquare }
        }
        if (badge === null && resolvedPly > 0) {
          const mv = game.moves[resolvedPly - 1]!
          const ann = [...game.annotations].reverse().find((a) => a.ply === resolvedPly && a.glyph !== null)
          const glyph = ann?.glyph ?? glyphForClassification(mv.classification)
          if (glyph !== null) badge = { square: mv.toSquare, glyph }
        }
        if (arrows.length === 0) {
          const annArrows = game.annotations.filter((a) => a.ply === resolvedPly).flatMap((a) => a.arrows)
          if (annArrows.length > 0) arrows = annArrows
        }
        if (highlights.length === 0) {
          const annHighlights = game.annotations.filter((a) => a.ply === resolvedPly).flatMap((a) => a.highlights)
          if (annHighlights.length > 0) highlights = annHighlights
        }
        if (evalScore === null && resolvedPly > 0) {
          const mv = game.moves[resolvedPly - 1]!
          if (mv.evalMate !== null) evalScore = { type: "mate", value: mv.evalMate }
          else if (mv.evalCp !== null) evalScore = { type: "cp", value: mv.evalCp }
        }
      } else if (request.fen !== undefined && request.fen.trim() !== "") {
        try {
          fen = new Chess(request.fen.trim()).fen()
        } catch (error) {
          throw new ChessServiceError("invalid", `invalid FEN: ${error instanceof Error ? error.message : String(error)}`)
        }
      } else {
        throw new ChessServiceError("invalid", "either gameId or fen is required to render a snapshot")
      }

      if (request.showEvalBar && evalScore === null) {
        try {
          const quick = await this.options.engine.search({
            fen,
            operation: "analyze",
            depth: 12,
            moveTimeMs: 400,
            multiPv: 1,
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          })
          evalScore = quick.lines[0]?.score ?? null
        } catch {
          // Graceful fallback when Stockfish is absent or busy
        }
      }

      const rendered = this.renderer.render({
        ...request,
        fen,
        lastMove,
        arrows,
        highlights,
        badge,
        evalScore,
        showEvalBar: Boolean(request.showEvalBar && evalScore !== null),
      })

      const metadata: Record<string, unknown> =
        game !== null && resolvedPly !== null
          ? {
              windowTarget: {
                kind: "builtin",
                app: "chess",
                ref: game.id,
                title: game.title,
                focus: { ply: resolvedPly },
              },
            }
          : {}

      let stored: ChessStoreContentResult
      try {
        stored = await this.options.storeContent({
          sessionId,
          mediaType: "image/png",
          filename: game !== null ? `${game.id}-ply-${resolvedPly}.png` : "chess-position.png",
          bytes: rendered.png,
          metadata,
        })
      } catch (error) {
        if (error instanceof ChessServiceError) throw error
        const message = error instanceof Error ? error.message : String(error)
        const lower = message.toLowerCase()
        const code =
          lower.includes("invalid") || lower.includes("too large") || lower.includes("unsupported")
            ? "invalid"
            : "unavailable"
        throw new ChessServiceError(code, `failed to store chess snapshot: ${message}`)
      }

      const defaultAlt =
        game !== null && resolvedPly !== null
          ? `${game.title} (ply ${resolvedPly})`
          : "Chess board snapshot"
      const alt = (request.alt ?? defaultAlt).replace(/[\r\n\[\]]/g, " ").trim() || "Chess board"

      return {
        storedContentId: stored.storedContentId,
        contentId: stored.contentId,
        mediaType: "image/png",
        byteLength: stored.byteLength,
        width: rendered.width,
        height: rendered.height,
        gameId: game?.id ?? null,
        ply: resolvedPly,
        markdown: `![${alt}](content://${stored.storedContentId})`,
      }
    })
  }

  async history(query: HistoryQueryOptions = {}): Promise<ChessHistoryResult> {
    return await this.tracedOp("history", async () =>
      this.options.store.queryHistory(query, new Set(this.engineControllers.keys())),
    )
  }

  async askCoach(input: {
    readonly gameId: string
    readonly sessionId: string
    readonly message?: string
    readonly ply?: number
  }): Promise<{ readonly inputId: string; readonly notificationId: string; readonly deduplicated: boolean }> {
    return await this.tracedOp("ask_coach", async () => {
      if (this.options.notifySession === undefined) {
        throw new ChessServiceError("unavailable", "harness notification channel is not connected")
      }
      const game = this.getGame(input.gameId)
      const ply = input.ply !== undefined && Number.isInteger(input.ply) && input.ply >= 0 && input.ply <= game.ply
        ? input.ply
        : game.ply
      const fen = ply === 0 ? game.initialFen : game.moves[ply - 1]!.fenAfter
      const recentMoves = game.moves.slice(Math.max(0, ply - 10), ply).map((m) => m.san).join(" ")
      const note = input.message?.trim() ?? ""
      const notificationId = `chess:${game.id}:coach:${ply}:${this.now()}`
      const bodyLines = [
        `Game: ${game.title} (${game.id})`,
        `Mode: ${game.mode} | Status: ${game.status} (${game.result}) | Viewing ply: ${ply}/${game.ply}`,
        `FEN: ${fen}`,
        recentMoves !== "" ? `Recent moves: ${recentMoves}` : "Initial position.",
        note !== "" ? `Player question: ${note}` : "Player asked for coaching advice on this position.",
      ]
      try {
        return await this.options.notifySession({
          sessionId: input.sessionId,
          notificationId,
          heading: `Chess Coach Request (${game.title})`,
          body: bodyLines.join("\n"),
          source: "chess",
        })
      } catch (error) {
        const classified = classifyNotifyFailure(error)
        throw new ChessServiceError(
          classified.reason === "rate_limited" ? "rate_limited" : "unavailable",
          classified.message,
        )
      }
    })
  }

  private async scheduleNextActor(
    game: ChessGameDetail,
    opts: { readonly allowAutoAdvance: boolean; readonly singleStep?: boolean },
  ): Promise<string | undefined> {
    if (game.status !== "active") return undefined
    const activeSeat = seatForTurn(game.seats, game.turn)
    if (activeSeat.kind === "human") return undefined

    if (isAutonomousMode(game.mode) && !opts.allowAutoAdvance) {
      return undefined
    }

    if (activeSeat.kind === "engine") {
      await this.spawnEngineTurn(game, activeSeat, opts.singleStep === true)
      return undefined
    }

    if (activeSeat.kind === "agent") {
      const current = await this.withGameLock(game.id, async () => {
        const latest = this.options.store.getGame(game.id)
        if (latest === null || latest.revision !== game.revision || latest.status !== "active") return null
        if (isAutonomousMode(latest.mode) && latest.autoPaused && opts.singleStep !== true) return null
        return latest
      })
      if (current === null) return undefined

      if (this.options.notifySession === undefined) {
        await this.pauseIfRevisionMatches(game.id, game.revision, "harness_disconnected")
        return "harness notification channel is unavailable"
      }
      const lastMove = current.moves.at(-1)
      const notificationId = `chess:${current.id}:ply:${current.ply}:step:${current.stepSeq}`
      const bodyLines = [
        `Game: ${current.title} (${current.id})`,
        `Your seat: ${current.turn === "w" ? "White" : "Black"} | Mode: ${current.mode} | Ply: ${current.ply}`,
        lastMove !== undefined ? `Last move: ${lastMove.san} (${lastMove.uci}) by ${lastMove.actorKind}` : "Game started; you have the first move.",
        `FEN: ${current.currentFen}`,
        `Play your move with chess_play_move(gameId=${JSON.stringify(current.id)}, move=...).`,
      ]
      try {
        await this.options.notifySession({
          sessionId: activeSeat.sessionId,
          notificationId,
          heading: `Chess Turn: ${current.title} (ply ${current.ply})`,
          body: bodyLines.join("\n"),
          source: "chess",
        })
        return undefined
      } catch (error) {
        const classified = classifyNotifyFailure(error)
        await this.pauseIfRevisionMatches(game.id, game.revision, classified.reason)
        return classified.message
      }
    }

    return undefined
  }

  private async pauseIfRevisionMatches(
    gameId: string,
    expectedRevision: number,
    reason: ChessAutoPausedReason,
  ): Promise<void> {
    await this.withGameLock(gameId, async () => {
      const latest = this.options.store.getGame(gameId)
      if (latest === null || latest.revision !== expectedRevision || !isAutonomousMode(latest.mode)) return
      const paused = this.options.store.updateGameControl({
        id: gameId,
        autoPaused: true,
        autoPausedReason: reason,
        updatedAt: this.now(),
      })
      if (paused !== null) this.emitUpdated(paused, "auto_paused")
    })
  }

  private async spawnEngineTurn(
    game: ChessGameDetail,
    seat: Extract<ChessSeat, { readonly kind: "engine" }>,
    singleStep: boolean,
  ): Promise<void> {
    const started = await this.withGameLock(game.id, async () => {
      const latest = this.options.store.getGame(game.id)
      if (
        latest === null ||
        latest.status !== "active" ||
        latest.ply !== game.ply ||
        latest.currentFen !== game.currentFen ||
        latest.stepSeq !== game.stepSeq
      ) {
        return null
      }
      if (isAutonomousMode(latest.mode) && latest.autoPaused && !singleStep) {
        return null
      }
      const activeSeat = seatForTurn(latest.seats, latest.turn)
      if (activeSeat.kind !== "engine") return null

      this.cancelInFlightEngine(game.id)
      const controller = new AbortController()
      this.engineControllers.set(game.id, controller)
      this.emitUpdated({ ...latest, engineThinking: true }, "engine_thinking")
      return { latest, controller }
    })
    if (started === null) return

    const { latest: initialGame, controller } = started
    const expectedPly = initialGame.ply
    const expectedFen = initialGame.currentFen
    const expectedStepSeq = initialGame.stepSeq

    let task!: Promise<void>
    task = (async () => {
      try {
        const analysis = await this.options.engine.search({
          fen: initialGame.currentFen,
          operation: "bestmove",
          multiPv: 1,
          engine: seat.engine ?? null,
          signal: controller.signal,
        })
        if (controller.signal.aborted || analysis.bestMoveUci === null) {
          if (!controller.signal.aborted && this.engineControllers.get(game.id) === controller) {
            this.engineControllers.delete(game.id)
            const summary = this.options.store.getGameSummary(game.id, false)
            if (summary !== null) this.emitUpdated(summary, "engine_stopped")
          }
          return
        }

        const committed = await this.withGameLock(game.id, async () => {
          if (controller.signal.aborted) return null
          const latest = this.options.store.getGame(game.id)
          if (
            latest === null ||
            latest.status !== "active" ||
            latest.ply !== expectedPly ||
            latest.currentFen !== expectedFen ||
            latest.stepSeq !== expectedStepSeq
          ) {
            return null
          }
          if (isAutonomousMode(latest.mode) && latest.autoPaused && !singleStep) {
            return null
          }
          return this.commitLockedMove(latest, analysis.bestMoveUci!, "engine", null)
        })

        const clearedActive = this.engineControllers.get(game.id) === controller
        if (clearedActive) {
          this.engineControllers.delete(game.id)
        }
        if (committed !== null) {
          this.emitUpdated(committed, "engine_move")
          if (committed.status === "active" && !singleStep) {
            await this.scheduleNextActor(committed, {
              allowAutoAdvance: !committed.autoPaused,
            })
          }
        } else if (clearedActive && !controller.signal.aborted) {
          const summary = this.options.store.getGameSummary(game.id, false)
          if (summary !== null) this.emitUpdated(summary, "engine_stopped")
        }
      } catch {
        if (this.engineControllers.get(game.id) === controller) {
          this.engineControllers.delete(game.id)
          const summary = this.options.store.getGameSummary(game.id, false)
          if (summary !== null) this.emitUpdated(summary, "engine_stopped")
        }
      } finally {
        if (this.engineControllers.get(game.id) === controller) {
          this.engineControllers.delete(game.id)
        }
        if (this.enginePromises.get(game.id) === task) {
          this.enginePromises.delete(game.id)
        }
      }
    })()

    this.enginePromises.set(game.id, task)
  }
}
