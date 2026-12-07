import { Chess, type Square } from "chess.js"
import {
  DEFAULT_CHESS_FEN,
  formatEvalScore,
  type ChessColor,
  type ChessEvalScore,
  type ChessGameDetail,
  type ChessMoveRecord,
  type ChessPieceCode,
  type ChessSoundKey,
} from "../shared/types.ts"

export type PieceTypeLetter = "p" | "n" | "b" | "r" | "q" | "k"

export type BoardPiece = {
  readonly color: ChessColor
  readonly type: PieceTypeLetter
  readonly code: ChessPieceCode
}

export type PlyPositionState = {
  readonly ply: number
  readonly fen: string
  readonly turn: ChessColor
  readonly inCheck: boolean
  readonly checkSquare: string | null
  readonly lastMove: { readonly from: string; readonly to: string } | null
  readonly pieces: ReadonlyMap<string, BoardPiece>
  readonly capturedByWhite: ReadonlyArray<PieceTypeLetter>
  readonly capturedByBlack: ReadonlyArray<PieceTypeLetter>
  readonly materialDiff: number // positive = White ahead, negative = Black ahead
  readonly chess: Chess
}

const PIECE_VALUES: Readonly<Record<PieceTypeLetter, number>> = {
  p: 1,
  n: 3,
  b: 3,
  r: 5,
  q: 9,
  k: 0,
}

const START_COUNTS: Readonly<Record<PieceTypeLetter, number>> = {
  q: 1,
  r: 2,
  b: 2,
  n: 2,
  p: 8,
  k: 1,
}

const CAPTURE_ORDER: ReadonlyArray<PieceTypeLetter> = ["q", "r", "b", "n", "p"]

export const FILES = ["a", "b", "c", "d", "e", "f", "g", "h"] as const
export const RANKS = ["8", "7", "6", "5", "4", "3", "2", "1"] as const

export const PIECE_UNICODE: Readonly<Record<ChessPieceCode, string>> = {
  wk: "♔",
  wq: "♕",
  wr: "♖",
  wb: "♗",
  wn: "♘",
  wp: "♙",
  bk: "♚",
  bq: "♛",
  br: "♜",
  bb: "♝",
  bn: "♞",
  bp: "♟",
}

/** Derives the full board position, check square, captured pieces, and material delta at `ply`. */
export const getPositionAtPly = (game: ChessGameDetail, requestedPly: number): PlyPositionState => {
  const ply = Math.max(0, Math.min(requestedPly, game.moves.length))
  const fen = ply === 0 ? game.initialFen : (game.moves[ply - 1]?.fenAfter ?? game.currentFen)
  let chess: Chess
  try {
    chess = new Chess(fen)
  } catch {
    chess = new Chess(DEFAULT_CHESS_FEN)
  }

  const pieces = new Map<string, BoardPiece>()
  const counts: Record<ChessColor, Record<PieceTypeLetter, number>> = {
    w: { p: 0, n: 0, b: 0, r: 0, q: 0, k: 0 },
    b: { p: 0, n: 0, b: 0, r: 0, q: 0, k: 0 },
  }
  let checkSquare: string | null = null
  const inCheck = chess.inCheck()
  const turn = chess.turn()

  const board = chess.board()
  for (let r = 0; r < 8; r++) {
    const row = board[r]
    if (row === undefined) continue
    for (let f = 0; f < 8; f++) {
      const cell = row[f]
      if (cell === null || cell === undefined) continue
      const sq = `${FILES[f]}${RANKS[r]}`
      const code = `${cell.color}${cell.type}` as ChessPieceCode
      pieces.set(sq, { color: cell.color, type: cell.type, code })
      counts[cell.color][cell.type] += 1
      if (inCheck && cell.type === "k" && cell.color === turn) {
        checkSquare = sq
      }
    }
  }

  const capturedByWhite: Array<PieceTypeLetter> = []
  const capturedByBlack: Array<PieceTypeLetter> = []
  let whiteMaterial = 0
  let blackMaterial = 0
  for (const type of CAPTURE_ORDER) {
    whiteMaterial += counts.w[type] * PIECE_VALUES[type]
    blackMaterial += counts.b[type] * PIECE_VALUES[type]
    const missingBlack = Math.max(0, START_COUNTS[type] - counts.b[type])
    for (let i = 0; i < missingBlack; i++) capturedByWhite.push(type)
    const missingWhite = Math.max(0, START_COUNTS[type] - counts.w[type])
    for (let i = 0; i < missingWhite; i++) capturedByBlack.push(type)
  }

  const last = ply > 0 ? game.moves[ply - 1] : undefined
  return {
    ply,
    fen,
    turn,
    inCheck,
    checkSquare,
    lastMove: last !== undefined ? { from: last.fromSquare, to: last.toSquare } : null,
    pieces,
    capturedByWhite,
    capturedByBlack,
    materialDiff: whiteMaterial - blackMaterial,
    chess,
  }
}

export type LegalTargets = {
  readonly targets: ReadonlySet<string>
  readonly captures: ReadonlySet<string>
  readonly promotions: ReadonlySet<string>
}

export const getLegalTargetsFrom = (chess: Chess, square: string): LegalTargets => {
  const targets = new Set<string>()
  const captures = new Set<string>()
  const promotions = new Set<string>()
  try {
    const moves = chess.moves({ square: square as Square, verbose: true })
    for (const m of moves) {
      targets.add(m.to)
      if (m.captured !== undefined || m.isEnPassant()) captures.add(m.to)
      if (m.isPromotion()) promotions.add(m.to)
    }
  } catch {
    // Invalid square -> empty sets
  }
  return { targets, captures, promotions }
}

export type MovePairRow = {
  readonly moveNumber: number
  readonly white: ChessMoveRecord | null
  readonly black: ChessMoveRecord | null
}

/** Pairs plies into standard two-column SAN move rows (respecting non-standard starting turn). */
export const buildMovePairs = (
  moves: ReadonlyArray<ChessMoveRecord>,
  initialFen: string,
): ReadonlyArray<MovePairRow> => {
  const parts = initialFen.split(" ")
  const startsBlack = parts[1] === "b"
  const startFullmove = Number.parseInt(parts[5] ?? "1", 10)
  const baseMoveNum = Number.isFinite(startFullmove) && startFullmove >= 1 ? startFullmove : 1

  const rows: Array<MovePairRow> = []
  let idx = 0
  let moveNumber = baseMoveNum

  if (startsBlack && moves.length > 0) {
    rows.push({ moveNumber, white: null, black: moves[0] ?? null })
    idx = 1
    moveNumber += 1
  }

  while (idx < moves.length) {
    const white = moves[idx] ?? null
    const black = moves[idx + 1] ?? null
    rows.push({ moveNumber, white, black })
    idx += 2
    moveNumber += 1
  }
  return rows
}

/** Computes White fill percentage (5..95 for cp, 100/0 for mate) and compact score label. */
export const formatEvalBar = (
  score: ChessEvalScore | null,
): { readonly whitePercent: number; readonly label: string } => {
  if (score === null) return { whitePercent: 50, label: "0.0" }
  const label = formatEvalScore(score)
  if (score.type === "mate") {
    return { whitePercent: score.value >= 0 ? 100 : 0, label }
  }
  // Smooth sigmoid mapping centipawns into 5%..95%
  const clamped = Math.max(-1000, Math.min(1000, score.value))
  const winProb = 1 / (1 + Math.exp(-0.004 * clamped))
  const whitePercent = Math.max(5, Math.min(95, Math.round(winProb * 100)))
  return { whitePercent, label }
}

/** Picks the appropriate chess sound effect for the latest move record. */
export const soundForMove = (move: ChessMoveRecord, game: ChessGameDetail): ChessSoundKey => {
  if (game.status === "completed") return "gameEnd"
  if (move.san.includes("+") || move.san.includes("#")) return "check"
  if (move.promotion !== null || move.san.includes("=")) return "promote"
  if (move.san.startsWith("O-O")) return "castle"
  if (move.san.includes("x")) return "capture"
  return "move"
}
