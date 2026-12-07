import { Chess } from "chess.js"
import { UCI_MOVE_PATTERN, type ChessColor, type ChessEvalScore } from "../shared/types.ts"

export type UciOptionBounds = {
  readonly min: number
  readonly max: number
  readonly defaultValue: number | null
}

export type ParsedUciInfo = {
  readonly depth: number
  readonly multipv: number
  readonly score: ChessEvalScore
  readonly pvUci: ReadonlyArray<string>
}

export const DEFAULT_UCI_ELO_BOUNDS: UciOptionBounds = {
  min: 1320,
  max: 3190,
  defaultValue: 1320,
}

export const DEFAULT_SKILL_LEVEL_BOUNDS: UciOptionBounds = {
  min: 0,
  max: 20,
  defaultValue: 20,
}

/** Validates a FEN strictly via chess.js and rejects control characters or newlines before UCI stdin use. */
export const validateFenForUci = (fen: string): { readonly ok: true; readonly normalized: string; readonly turn: ChessColor } | { readonly ok: false; readonly message: string } => {
  if (typeof fen !== "string" || fen.trim() === "") {
    return { ok: false, message: "FEN must be a non-empty string" }
  }
  if (/[\r\n\0]/.test(fen)) {
    return { ok: false, message: "FEN must not contain control characters or newlines" }
  }
  const trimmed = fen.trim()
  try {
    const chess = new Chess(trimmed)
    return { ok: true, normalized: chess.fen(), turn: chess.turn() }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "invalid FEN" }
  }
}

/** Validates a sequence of UCI move tokens strictly against `/^[a-h][1-8][a-h][1-8][qrbn]?$/`. */
export const validateUciMoves = (moves: ReadonlyArray<string>): { readonly ok: true; readonly moves: ReadonlyArray<string> } | { readonly ok: false; readonly message: string } => {
  for (const move of moves) {
    if (typeof move !== "string" || !UCI_MOVE_PATTERN.test(move)) {
      return { ok: false, message: `invalid UCI move token: ${JSON.stringify(move)}` }
    }
  }
  return { ok: true, moves: [...moves] }
}

/** Parses `option name <name> type spin [default <d>] [min <min>] [max <max>]` lines from `uci` output. */
export const parseUciSpinOption = (line: string): { readonly name: string; readonly bounds: UciOptionBounds } | null => {
  const match = /^option\s+name\s+(.+?)\s+type\s+spin(?:\s+(.*))?$/.exec(line.trim())
  if (match === null) return null
  const name = match[1]!.trim()
  const rest = match[2] ?? ""
  const minMatch = /\bmin\s+(-?\d+)\b/.exec(rest)
  const maxMatch = /\bmax\s+(-?\d+)\b/.exec(rest)
  if (minMatch === null || maxMatch === null) return null
  const defaultMatch = /\bdefault\s+(-?\d+)\b/.exec(rest)
  const min = Number.parseInt(minMatch[1]!, 10)
  const max = Number.parseInt(maxMatch[1]!, 10)
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max) return null
  return {
    name,
    bounds: {
      min,
      max,
      defaultValue: defaultMatch === null ? null : Number.parseInt(defaultMatch[1]!, 10),
    },
  }
}

/** Clamps a requested Elo rating to the engine-reported `UCI_Elo` spin option bounds. */
export const clampUciElo = (elo: number, bounds: UciOptionBounds = DEFAULT_UCI_ELO_BOUNDS): number => {
  const rounded = Math.round(elo)
  return Math.max(bounds.min, Math.min(bounds.max, rounded))
}

/** Clamps a requested Skill Level to the engine-reported bounds (0..20). */
export const clampSkillLevel = (skill: number, bounds: UciOptionBounds = DEFAULT_SKILL_LEVEL_BOUNDS): number => {
  const rounded = Math.round(skill)
  return Math.max(bounds.min, Math.min(bounds.max, rounded))
}

/**
 * Parses a UCI `info` line containing `depth`, `score cp|mate`, and optional `multipv` and `pv`.
 * Normalizes the score from side-to-move perspective into White's perspective.
 */
export const parseUciInfo = (line: string, sideToMove: ChessColor): ParsedUciInfo | null => {
  const trimmed = line.trim()
  if (!trimmed.startsWith("info ")) return null
  const tokens = trimmed.split(/\s+/)
  let depth: number | null = null
  let multipv = 1
  let score: ChessEvalScore | null = null
  let pvStart = -1

  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (token === "string") {
      return null
    }
    if (token === "depth" && i + 1 < tokens.length) {
      const parsed = Number.parseInt(tokens[i + 1]!, 10)
      if (Number.isSafeInteger(parsed) && parsed >= 0) depth = parsed
      i += 1
      continue
    }
    if (token === "multipv" && i + 1 < tokens.length) {
      const parsed = Number.parseInt(tokens[i + 1]!, 10)
      if (Number.isSafeInteger(parsed) && parsed >= 1) multipv = parsed
      i += 1
      continue
    }
    if (token === "score" && i + 2 < tokens.length) {
      const kind = tokens[i + 1]!
      const raw = Number.parseInt(tokens[i + 2]!, 10)
      if ((kind === "cp" || kind === "mate") && Number.isSafeInteger(raw)) {
        const sign = sideToMove === "w" ? 1 : -1
        score = { type: kind, value: raw * sign }
      }
      i += 2
      continue
    }
    if (token === "pv") {
      pvStart = i + 1
      break
    }
  }

  if (depth === null || score === null) return null
  const pvUci: Array<string> = []
  if (pvStart !== -1) {
    for (let i = pvStart; i < tokens.length; i += 1) {
      const candidate = tokens[i]!
      if (UCI_MOVE_PATTERN.test(candidate)) {
        pvUci.push(candidate)
      } else {
        break
      }
    }
  }
  return { depth, multipv, score, pvUci }
}

/** Parses `bestmove <uci>` from engine stdout; returns null when engine prints `bestmove (none)`. */
export const parseBestMove = (line: string): { readonly found: true; readonly move: string | null } | { readonly found: false } => {
  const match = /^bestmove\s+(\S+)/.exec(line.trim())
  if (match === null) return { found: false }
  const token = match[1]!
  if (token === "(none)" || token === "0000") return { found: true, move: null }
  if (!UCI_MOVE_PATTERN.test(token)) return { found: true, move: null }
  return { found: true, move: token }
}

/** Converts a UCI principal variation into SAN notation from `fen`, stopping cleanly at the first illegal move. */
export const pvUciToSan = (fen: string, pvUci: ReadonlyArray<string>): ReadonlyArray<string> => {
  const san: Array<string> = []
  let chess: Chess
  try {
    chess = new Chess(fen)
  } catch {
    return san
  }
  for (const uci of pvUci) {
    if (!UCI_MOVE_PATTERN.test(uci)) break
    try {
      const from = uci.slice(0, 2)
      const to = uci.slice(2, 4)
      const promotion = uci.length === 5 ? uci[4] : undefined
      const applied = chess.move(promotion === undefined ? { from, to } : { from, to, promotion })
      if (applied === null) break
      san.push(applied.san)
    } catch {
      break
    }
  }
  return san
}
