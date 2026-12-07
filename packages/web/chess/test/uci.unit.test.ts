import { describe, expect, test } from "bun:test"
import {
  DEFAULT_CHESS_FEN,
  deriveGameMode,
  formatEvalScore,
  glyphForClassification,
} from "../src/shared/types.ts"
import {
  clampSkillLevel,
  clampUciElo,
  parseBestMove,
  parseUciInfo,
  parseUciSpinOption,
  pvUciToSan,
  validateFenForUci,
  validateUciMoves,
} from "../src/server/uci.ts"

describe("UCI parsing, validation, and clamping (unit)", () => {
  test("validates legal FENs and rejects malformed or injection FENs", () => {
    const ok = validateFenForUci(DEFAULT_CHESS_FEN)
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.turn).toBe("w")
      expect(ok.normalized).toBe(DEFAULT_CHESS_FEN)
    }

    expect(validateFenForUci("").ok).toBe(false)
    expect(validateFenForUci("not a fen").ok).toBe(false)
    expect(validateFenForUci(`${DEFAULT_CHESS_FEN}\nquit`).ok).toBe(false)
    expect(validateFenForUci(`${DEFAULT_CHESS_FEN}\rgo`).ok).toBe(false)
  })

  test("validates UCI move tokens strictly", () => {
    expect(validateUciMoves(["e2e4", "e7e5", "g1f3", "e7e8q"]).ok).toBe(true)
    expect(validateUciMoves(["e2e4\nquit"]).ok).toBe(false)
    expect(validateUciMoves(["e2e4 e7e5"]).ok).toBe(false)
    expect(validateUciMoves(["e9e4"]).ok).toBe(false)
    expect(validateUciMoves(["e7e8k"]).ok).toBe(false)
    expect(validateUciMoves(["O-O"]).ok).toBe(false)
  })

  test("parses UCI spin options and clamps Elo and Skill Level to reported bounds", () => {
    const eloOpt = parseUciSpinOption("option name UCI_Elo type spin default 1320 min 1320 max 3190")
    expect(eloOpt).toEqual({
      name: "UCI_Elo",
      bounds: { min: 1320, max: 3190, defaultValue: 1320 },
    })
    expect(clampUciElo(600, eloOpt!.bounds)).toBe(1320)
    expect(clampUciElo(1800, eloOpt!.bounds)).toBe(1800)
    expect(clampUciElo(4500, eloOpt!.bounds)).toBe(3190)

    const skillOpt = parseUciSpinOption("option name Skill Level type spin default 20 min 0 max 20")
    expect(skillOpt).toEqual({
      name: "Skill Level",
      bounds: { min: 0, max: 20, defaultValue: 20 },
    })
    expect(clampSkillLevel(-5, skillOpt!.bounds)).toBe(0)
    expect(clampSkillLevel(25, skillOpt!.bounds)).toBe(20)
    expect(parseUciSpinOption("option name UCI_LimitStrength type check default false")).toBeNull()
  })

  test("parses UCI info lines and normalizes cp/mate scores to White perspective", () => {
    const whiteInfo = parseUciInfo(
      "info depth 14 seldepth 20 multipv 1 score cp 42 nodes 12345 pv e2e4 e7e5 g1f3",
      "w",
    )
    expect(whiteInfo).toEqual({
      depth: 14,
      multipv: 1,
      score: { type: "cp", value: 42 },
      pvUci: ["e2e4", "e7e5", "g1f3"],
    })

    const blackInfo = parseUciInfo(
      "info depth 12 multipv 2 score cp 85 pv e7e5 g1f3",
      "b",
    )
    expect(blackInfo).toEqual({
      depth: 12,
      multipv: 2,
      score: { type: "cp", value: -85 },
      pvUci: ["e7e5", "g1f3"],
    })

    const blackMate = parseUciInfo("info depth 10 multipv 1 score mate 3 pv d8h4", "b")
    expect(blackMate?.score).toEqual({ type: "mate", value: -3 })
    expect(parseUciInfo("info string NNUE evaluation using nn-test.nnue", "w")).toBeNull()
  })

  test("parses bestmove lines and converts PV UCI lines to SAN", () => {
    expect(parseBestMove("bestmove e2e4 ponder e7e5")).toEqual({ found: true, move: "e2e4" })
    expect(parseBestMove("bestmove (none)")).toEqual({ found: true, move: null })
    expect(parseBestMove("info depth 1")).toEqual({ found: false })
    expect(pvUciToSan(DEFAULT_CHESS_FEN, ["e2e4", "e7e5", "g1f3"])).toEqual(["e4", "e5", "Nf3"])
  })

  test("derives all 5 valid game modes and refuses engine vs engine", () => {
    expect(deriveGameMode({ white: { kind: "human" }, black: { kind: "engine" } })).toBe("human_vs_engine")
    expect(deriveGameMode({ white: { kind: "human" }, black: { kind: "agent", sessionId: "s1" } })).toBe("human_vs_agent")
    expect(deriveGameMode({ white: { kind: "human" }, black: { kind: "human" } })).toBe("human_vs_human")
    expect(deriveGameMode({ white: { kind: "agent", sessionId: "s1" }, black: { kind: "engine" } })).toBe("agent_vs_engine")
    expect(
      deriveGameMode({
        white: { kind: "agent", sessionId: "s1" },
        black: { kind: "agent", sessionId: "s2" },
      }),
    ).toBe("agent_vs_agent")
    expect(deriveGameMode({ white: { kind: "engine" }, black: { kind: "engine" } })).toBeNull()

    expect(formatEvalScore({ type: "cp", value: 145 })).toBe("+1.5")
    expect(formatEvalScore({ type: "cp", value: -80 })).toBe("-0.8")
    expect(formatEvalScore({ type: "mate", value: 3 })).toBe("M3")
    expect(formatEvalScore({ type: "mate", value: -2 })).toBe("-M2")
    expect(glyphForClassification("blunder")).toBe("??")
    expect(glyphForClassification("brilliant")).toBe("!!")
  })
})
