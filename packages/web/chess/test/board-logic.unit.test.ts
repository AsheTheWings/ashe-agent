import { describe, expect, test } from "bun:test"
import { DEFAULT_CHESS_FEN, type ChessGameDetail, type ChessMoveRecord } from "../src/shared/types.ts"
import {
  buildMovePairs,
  formatEvalBar,
  getLegalTargetsFrom,
  getPositionAtPly,
  soundForMove,
} from "../src/client/board-logic.ts"

const sampleGame = (): ChessGameDetail => ({
  id: "chess_demo",
  title: "Demo Game",
  sessionId: "sess-1",
  mode: "human_vs_engine",
  seats: { white: { kind: "human" }, black: { kind: "engine" } },
  initialFen: DEFAULT_CHESS_FEN,
  currentFen: "rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
  pgn: "1. e4 d5",
  turn: "w",
  ply: 2,
  inCheck: false,
  status: "active",
  result: "*",
  termination: null,
  opening: "Scandinavian Defense",
  eco: "B01",
  autoBudget: 20,
  autoPliesUsed: 0,
  autoPaused: false,
  autoPausedReason: null,
  stepSeq: 0,
  revision: 3,
  createdAt: 1000,
  updatedAt: 2000,
  engineThinking: false,
  moves: [
    {
      id: 1,
      gameId: "chess_demo",
      ply: 1,
      san: "e4",
      uci: "e2e4",
      fromSquare: "e2",
      toSquare: "e4",
      promotion: null,
      fenAfter: "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
      actorKind: "human",
      actorSessionId: null,
      evalCp: 25,
      evalMate: null,
      classification: "good",
      bestMoveUci: "e2e4",
      createdAt: 1100,
    },
    {
      id: 2,
      gameId: "chess_demo",
      ply: 2,
      san: "d5",
      uci: "d7d5",
      fromSquare: "d7",
      toSquare: "d5",
      promotion: null,
      fenAfter: "rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
      actorKind: "engine",
      actorSessionId: null,
      evalCp: 65,
      evalMate: null,
      classification: null,
      bestMoveUci: "e4d5",
      createdAt: 1500,
    },
  ],
  annotations: [],
})

describe("chess client board-logic (unit)", () => {
  test("getPositionAtPly derives pieces, lastMove, legal captures, and move pairs", () => {
    const game = sampleGame()
    const ply0 = getPositionAtPly(game, 0)
    expect(ply0.ply).toBe(0)
    expect(ply0.lastMove).toBeNull()
    expect(ply0.pieces.get("e2")?.code).toBe("wp")

    const ply2 = getPositionAtPly(game, 2)
    expect(ply2.ply).toBe(2)
    expect(ply2.lastMove).toEqual({ from: "d7", to: "d5" })
    expect(ply2.turn).toBe("w")
    const legal = getLegalTargetsFrom(ply2.chess, "e4")
    expect(legal.targets.has("e5")).toBe(true)
    expect(legal.targets.has("d5")).toBe(true)
    expect(legal.captures.has("d5")).toBe(true)

    const pairs = buildMovePairs(game.moves, game.initialFen)
    expect(pairs).toHaveLength(1)
    expect(pairs[0]?.moveNumber).toBe(1)
    expect(pairs[0]?.white?.san).toBe("e4")
    expect(pairs[0]?.black?.san).toBe("d5")
  })

  test("formatEvalBar maps cp and mate scores into bounded percentages and labels", () => {
    expect(formatEvalBar(null)).toEqual({ whitePercent: 50, label: "0.0" })
    expect(formatEvalBar({ type: "mate", value: 3 })).toEqual({ whitePercent: 100, label: "M3" })
    expect(formatEvalBar({ type: "mate", value: -2 })).toEqual({ whitePercent: 0, label: "-M2" })
    const plus = formatEvalBar({ type: "cp", value: 150 })
    expect(plus.label).toBe("+1.5")
    expect(plus.whitePercent).toBeGreaterThan(60)
    expect(plus.whitePercent).toBeLessThan(95)
  })

  test("soundForMove classifies move, capture, check, castle, promote, and gameEnd", () => {
    const game = sampleGame()
    const baseMove: ChessMoveRecord = game.moves[0]!
    expect(soundForMove(baseMove, game)).toBe("move")
    expect(soundForMove({ ...baseMove, san: "exd5" }, game)).toBe("capture")
    expect(soundForMove({ ...baseMove, san: "Qh5+" }, game)).toBe("check")
    expect(soundForMove({ ...baseMove, san: "O-O" }, game)).toBe("castle")
    expect(soundForMove({ ...baseMove, san: "e8=Q", promotion: "q" }, game)).toBe("promote")
    expect(soundForMove(baseMove, { ...game, status: "completed", result: "1-0" })).toBe("gameEnd")
  })
})
