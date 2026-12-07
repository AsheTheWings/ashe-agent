export const WEB_CHESS_PATH = "/v1/web/chess" as const
export const WEB_CHESS_ASSETS_PATH = "/v1/web/chess/assets" as const

export const CHESS_PIECE_CODES = [
  "wk",
  "wq",
  "wr",
  "wb",
  "wn",
  "wp",
  "bk",
  "bq",
  "br",
  "bb",
  "bn",
  "bp",
] as const

export type ChessPieceCode = (typeof CHESS_PIECE_CODES)[number]
export type ChessColor = "w" | "b"
export type ChessSide = "white" | "black"
export type ChessSeatKind = "human" | "engine" | "agent"

export type ChessEngineConfig = {
  readonly elo?: number | null
  readonly skillLevel?: number | null
  readonly depth?: number | null
  readonly moveTimeMs?: number | null
}

export type ChessSeat =
  | { readonly kind: "human"; readonly label?: string }
  | { readonly kind: "engine"; readonly label?: string; readonly engine?: ChessEngineConfig }
  | { readonly kind: "agent"; readonly sessionId: string; readonly label?: string }

export type ChessSeats = {
  readonly white: ChessSeat
  readonly black: ChessSeat
}

export type ChessGameMode =
  | "human_vs_engine"
  | "human_vs_agent"
  | "human_vs_human"
  | "agent_vs_engine"
  | "agent_vs_agent"

export type ChessGameStatus = "active" | "completed"
export type ChessGameResult = "*" | "1-0" | "0-1" | "1/2-1/2"
export type ChessTermination =
  | "checkmate"
  | "stalemate"
  | "draw_repetition"
  | "draw_fifty_move"
  | "draw_insufficient"
  | "draw_agreement"
  | "resignation"
  | null

export type ChessAutoPausedReason = "manual" | "budget_exhausted" | "rate_limited" | "harness_disconnected" | null

export const CHESS_MOVE_CLASSIFICATIONS = [
  "brilliant",
  "great",
  "best",
  "good",
  "inaccuracy",
  "mistake",
  "blunder",
  "book",
] as const

export type ChessMoveClassification = (typeof CHESS_MOVE_CLASSIFICATIONS)[number]

export const CHESS_GLYPHS = ["!!", "!", "!?", "?!", "?", "??"] as const
export type ChessGlyph = (typeof CHESS_GLYPHS)[number]

export const CHESS_OVERLAY_COLORS = ["green", "red", "amber", "blue"] as const
export type ChessOverlayColor = (typeof CHESS_OVERLAY_COLORS)[number]

export type ChessArrow = {
  readonly from: string
  readonly to: string
  readonly color?: ChessOverlayColor
}

export type ChessHighlight = {
  readonly square: string
  readonly color?: ChessOverlayColor
}

export type ChessEvalScore =
  | { readonly type: "cp"; readonly value: number }
  | { readonly type: "mate"; readonly value: number }

export type ChessPvLine = {
  readonly multipv: number
  readonly depth: number
  readonly score: ChessEvalScore
  readonly pvUci: ReadonlyArray<string>
  readonly pvSan: ReadonlyArray<string>
}

export type ChessAnalysisResult = {
  readonly fen: string
  readonly bestMoveUci: string | null
  readonly bestMoveSan: string | null
  readonly depth: number
  readonly lines: ReadonlyArray<ChessPvLine>
}

export type ChessMoveRecord = {
  readonly id: number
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
  readonly evalCp: number | null
  readonly evalMate: number | null
  readonly classification: ChessMoveClassification | null
  readonly bestMoveUci: string | null
  readonly createdAt: number
}

export type ChessAnnotationRecord = {
  readonly id: string
  readonly gameId: string
  readonly ply: number
  readonly authorKind: ChessSeatKind
  readonly authorSessionId: string | null
  readonly comment: string
  readonly glyph: ChessGlyph | null
  readonly arrows: ReadonlyArray<ChessArrow>
  readonly highlights: ReadonlyArray<ChessHighlight>
  readonly createdAt: number
}

export type ChessGameSummary = {
  readonly id: string
  readonly title: string
  readonly sessionId: string | null
  readonly mode: ChessGameMode
  readonly seats: ChessSeats
  readonly initialFen: string
  readonly currentFen: string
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
  readonly stepSeq: number
  readonly revision: number
  readonly engineThinking: boolean
  readonly createdAt: number
  readonly updatedAt: number
}

export type ChessGameDetail = ChessGameSummary & {
  readonly pgn: string
  readonly moves: ReadonlyArray<ChessMoveRecord>
  readonly annotations: ReadonlyArray<ChessAnnotationRecord>
}

export type ChessBoardTheme = {
  readonly name: string
  readonly slug: string
  readonly light?: string | null
  readonly dark?: string | null
  readonly coordLight?: string | null
  readonly coordDark?: string | null
  readonly preview: string | null
  readonly texture: string | null
}

export type ChessPieceTheme = {
  readonly name: string
  readonly slug: string
  readonly dir150: string
  readonly dir300: string | null
}

export type ChessSvgPieces = {
  readonly files: Readonly<Record<ChessPieceCode, string>>
  readonly license?: {
    readonly name: string
    readonly text: string
  }
}

export type ChessSoundKey = "move" | "capture" | "check" | "castle" | "promote" | "gameEnd"

export type ChessSoundPack = {
  readonly name: string
  readonly slug: string
  readonly dir: string | null
  readonly files: ReadonlyArray<string>
}

export type ChessAssetCatalog = {
  readonly pieceCodes: ReadonlyArray<ChessPieceCode>
  readonly boards: ReadonlyArray<ChessBoardTheme>
  readonly pieces: ReadonlyArray<ChessPieceTheme>
  readonly svgPieces?: ChessSvgPieces
  readonly sounds: ReadonlyArray<ChessSoundPack>
}

export type ChessHistorySummaryStats = {
  readonly totalGames: number
  readonly completedGames: number
  readonly activeGames: number
  readonly whiteWins: number
  readonly blackWins: number
  readonly draws: number
  readonly humanWins: number
  readonly humanLosses: number
  readonly humanDraws: number
  readonly byMode: Readonly<Record<string, number>>
  readonly classifications: Readonly<Record<string, number>>
  readonly topOpenings: ReadonlyArray<{
    readonly opening: string
    readonly eco: string | null
    readonly games: number
  }>
}

export type ChessHistoryAnnotatedMove = {
  readonly gameId: string
  readonly gameTitle: string
  readonly ply: number
  readonly san: string
  readonly uci: string
  readonly classification: ChessMoveClassification | null
  readonly evalCp: number | null
  readonly evalMate: number | null
  readonly bestMoveUci: string | null
  readonly comment: string | null
  readonly glyph: ChessGlyph | null
  readonly createdAt: number
}

export type ChessHistoryResult = {
  readonly games: ReadonlyArray<ChessGameSummary & { readonly pgn?: string }>
  readonly stats: ChessHistorySummaryStats
  readonly notableMoves: ReadonlyArray<ChessHistoryAnnotatedMove>
}

export type ChessSnapshotRequest = {
  readonly gameId?: string
  readonly ply?: number
  readonly fen?: string
  readonly orientation?: ChessSide
  readonly boardTheme?: string
  readonly pieceTheme?: string
  readonly arrows?: ReadonlyArray<ChessArrow>
  readonly highlights?: ReadonlyArray<ChessHighlight>
  readonly lastMove?: { readonly from: string; readonly to: string } | null
  readonly badge?: { readonly square: string; readonly glyph: ChessGlyph } | null
  readonly evalScore?: ChessEvalScore | null
  readonly showEvalBar?: boolean
  readonly showCoords?: boolean
  readonly size?: number
}

export const DEFAULT_CHESS_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1" as const
export const DEFAULT_AUTO_PLY_BUDGET = 20 as const
export const UCI_MOVE_PATTERN = /^[a-h][1-8][a-h][1-8][qrbn]?$/
export const SQUARE_PATTERN = /^[a-h][1-8]$/

export const deriveGameMode = (seats: ChessSeats): ChessGameMode | null => {
  const w = seats.white.kind
  const b = seats.black.kind
  if (w === "engine" && b === "engine") return null
  if (w === "human" && b === "human") return "human_vs_human"
  if ((w === "human" && b === "engine") || (w === "engine" && b === "human")) return "human_vs_engine"
  if ((w === "human" && b === "agent") || (w === "agent" && b === "human")) return "human_vs_agent"
  if ((w === "agent" && b === "engine") || (w === "engine" && b === "agent")) return "agent_vs_engine"
  return "agent_vs_agent"
}

export const glyphForClassification = (classification: ChessMoveClassification | null | undefined): ChessGlyph | null => {
  switch (classification) {
    case "brilliant":
      return "!!"
    case "great":
      return "!"
    case "inaccuracy":
      return "?!"
    case "mistake":
      return "?"
    case "blunder":
      return "??"
    default:
      return null
  }
}

export const formatEvalScore = (score: ChessEvalScore): string => {
  if (score.type === "mate") {
    return score.value >= 0 ? `M${score.value}` : `-M${Math.abs(score.value)}`
  }
  const tenths = Math.round(Math.abs(score.value) / 10)
  if (tenths === 0) return "0.0"
  const sign = score.value > 0 ? "+" : "-"
  return `${sign}${(tenths / 10).toFixed(1)}`
}
