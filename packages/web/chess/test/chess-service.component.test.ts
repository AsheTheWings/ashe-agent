import { Database } from "bun:sqlite"
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ChessAnalysisResult } from "../src/shared/types.ts"
import { ChessAssetCatalogLoader, defaultBundledChessAssetsDir } from "../src/server/assets.ts"
import {
  ChessMigrationError,
  applyChessMigrations,
  embeddedChessMigrations,
  readChessMigrationStatus,
} from "../src/server/migrations.ts"
import { ChessService, ChessServiceError, type ChessBroadcastEvent } from "../src/server/service.ts"
import { StockfishError, StockfishPool, type StockfishSearchRequest } from "../src/server/stockfish.ts"
import { ChessStore } from "../src/server/store.ts"
import { createChessToolHandler } from "../src/server/tools.ts"

const tempDirs: Array<string> = []
const makeDb = () => {
  const dir = mkdtempSync(join(tmpdir(), "ashe-chess-service-test-"))
  tempDirs.push(dir)
  const db = new Database(join(dir, "chess.sqlite"), { create: true, strict: true })
  db.run("PRAGMA foreign_keys = ON")
  applyChessMigrations(db)
  return { dir, db, store: new ChessStore(db) }
}

class FakeStockfishPool extends StockfishPool {
  constructor(
    private readonly handler: (req: StockfishSearchRequest) => Promise<ChessAnalysisResult>,
  ) {
    super({
      binaryPath: null,
      threads: 1,
      hashMb: 16,
      maxMoveTimeMs: 1000,
      maxDepth: 12,
      maxProcesses: 2,
      multiPvMax: 3,
    })
  }
  override async search(request: StockfishSearchRequest): Promise<ChessAnalysisResult> {
    return await this.handler(request)
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("ChessService, migrations, multi-seat rules, wake-up policy, and chess_* tools (component)", () => {
  test("migrations apply cleanly, rerun as no-op, and refuse drift", () => {
    const dir = mkdtempSync(join(tmpdir(), "ashe-chess-mig-"))
    tempDirs.push(dir)
    const db = new Database(join(dir, "chess.sqlite"), { create: true, strict: true })
    const migs = embeddedChessMigrations()
    expect(applyChessMigrations(db, migs)).toBe(migs.length)
    expect(applyChessMigrations(db, migs)).toBe(0)
    const status = readChessMigrationStatus(db, migs)
    expect(status.applied.length).toBe(migs.length)
    expect(status.pending).toEqual([])

    db.run("UPDATE chess_schema_migrations SET sha256 = 'deadbeef' WHERE position = 1")
    expect(() => readChessMigrationStatus(db, migs)).toThrow(ChessMigrationError)
    db.close()
  })

  test("enforces multi-seat rules, refuses engine vs engine, wrong seat, and completed moves", async () => {
    const { store, db } = makeDb()
    const broadcasts: Array<ChessBroadcastEvent> = []
    const openedTargets: Array<Record<string, unknown>> = []
    const assets = new ChessAssetCatalogLoader(defaultBundledChessAssetsDir())
    const engine = new FakeStockfishPool(async (req) => ({
      fen: req.fen,
      bestMoveUci: "e7e5",
      bestMoveSan: "e5",
      depth: 8,
      lines: [{ multipv: 1, depth: 8, score: { type: "cp", value: 10 }, pvUci: ["e7e5"], pvSan: ["e5"] }],
    }))
    const service = new ChessService({
      store,
      engine,
      assets,
      broadcast: (ev) => broadcasts.push(ev),
      openWindow: async (_sid, target) => {
        openedTargets.push(target as Record<string, unknown>)
      },
    })

    // Engine vs engine refused
    await expect(
      service.createGame({ seats: { white: { kind: "engine" }, black: { kind: "engine" } } }),
    ).rejects.toThrow(ChessServiceError)

    // Player vs Engine: human plays e4, engine automatically replies e5
    const game = await service.createGame({
      title: "Engine Match",
      sessionId: "sess-1",
      seats: { white: { kind: "human" }, black: { kind: "engine", engine: { elo: 1500 } } },
    })
    expect(game.mode).toBe("human_vs_engine")

    // Wrong seat (agent trying to play White's human seat) refused
    await expect(
      service.playMove({ gameId: game.id, move: "e4", actorKind: "agent", actorSessionId: "s1" }),
    ).rejects.toMatchObject({ code: "wrong_seat" })

    await service.playMove({ gameId: game.id, move: "e4", actorKind: "human" })
    await service.waitForEngine(game.id)
    const afterReply = service.getGame(game.id)
    expect(afterReply.ply).toBe(2)
    expect(afterReply.moves.map((m) => m.san)).toEqual(["e4", "e5"])
    expect(afterReply.moves[1]?.actorKind).toBe("engine")

    // Takeback in human_vs_engine removes both engine reply and human move (2 plies)
    const undone = await service.takeback(game.id)
    expect(undone.ply).toBe(0)

    // Resign completes game and blocks further moves
    const resigned = await service.resign(game.id, "white")
    expect(resigned.status).toBe("completed")
    expect(resigned.result).toBe("0-1")
    expect(resigned.termination).toBe("resignation")
    await expect(service.playMove({ gameId: game.id, move: "d4", actorKind: "human" })).rejects.toMatchObject({
      code: "conflict",
    })
    expect(broadcasts.some((b) => b.reason === "engine_move")).toBe(true)
    expect(openedTargets.length).toBeGreaterThan(0)
    expect(openedTargets[0]?.focus).toBeUndefined()
    db.close()
  })

  test("cancels in-flight Stockfish reply cleanly on Takeback and Pause without committing stale move", async () => {
    const { store, db } = makeDb()
    const assets = new ChessAssetCatalogLoader(defaultBundledChessAssetsDir())
    let releaseSearch!: () => void
    let aborted = false
    const engine = new FakeStockfishPool(
      (req) =>
        new Promise<ChessAnalysisResult>((resolve, reject) => {
          const onAbort = () => {
            aborted = true
            reject(new StockfishError("canceled", "canceled"))
          }
          req.signal?.addEventListener("abort", onAbort, { once: true })
          releaseSearch = () =>
            resolve({
              fen: req.fen,
              bestMoveUci: "e7e5",
              bestMoveSan: "e5",
              depth: 10,
              lines: [{ multipv: 1, depth: 10, score: { type: "cp", value: 0 }, pvUci: ["e7e5"], pvSan: ["e5"] }],
            })
        }),
    )
    const service = new ChessService({ store, engine, assets })
    const game = await service.createGame({
      seats: { white: { kind: "human" }, black: { kind: "engine" } },
    })
    await service.playMove({ gameId: game.id, move: "e4", actorKind: "human" })
    expect(service.getGame(game.id).engineThinking).toBe(true)

    const undone = await service.takeback(game.id)
    expect(aborted).toBe(true)
    expect(undone.ply).toBe(0)
    releaseSearch?.()
    await service.waitForEngine(game.id)
    expect(service.getGame(game.id).ply).toBe(0)
    db.close()
  })

  test("Player vs Agent emits deterministic 1:1 session.notify and preserves move on transient notify error", async () => {
    const { store, db } = makeDb()
    const assets = new ChessAssetCatalogLoader(defaultBundledChessAssetsDir())
    const notifications: Array<{ sessionId: string; notificationId: string; heading: string }> = []
    let failNext = false
    const service = new ChessService({
      store,
      engine: new FakeStockfishPool(async () => {
        throw new StockfishError("engine_unavailable", "no engine")
      }),
      assets,
      notifySession: async (input) => {
        if (failNext) {
          failNext = false
          throw new Error("harness connection closed")
        }
        notifications.push({
          sessionId: input.sessionId,
          notificationId: input.notificationId,
          heading: input.heading,
        })
        return { inputId: "inp_1", notificationId: input.notificationId, deduplicated: false }
      },
    })

    const game = await service.createGame({
      title: "Coach Game",
      seats: { white: { kind: "human" }, black: { kind: "agent", sessionId: "sess-coach" } },
    })

    const res1 = await service.playMove({ gameId: game.id, move: "e4", actorKind: "human" })
    expect(res1.game.ply).toBe(1)
    expect(res1.notificationWarning).toBeUndefined()
    expect(notifications).toHaveLength(1)
    expect(notifications[0]!.notificationId).toBe(`chess:${game.id}:ply:1:step:0`)

    // Agent plays reply
    await service.playMove({ gameId: game.id, move: "e5", actorKind: "agent", actorSessionId: "sess-coach" })

    // Transient failure on next human move preserves persisted legal move and surfaces warning
    failNext = true
    const res3 = await service.playMove({ gameId: game.id, move: "Nf3", actorKind: "human" })
    expect(res3.game.ply).toBe(3)
    expect(res3.notificationWarning).toContain("connection closed")
    expect(service.getGame(game.id).ply).toBe(3)
    db.close()
  })

  test("Agent vs Agent enforces autoBudget, rate-limit pause, and Pause/Resume/Step", async () => {
    const { store, db } = makeDb()
    const assets = new ChessAssetCatalogLoader(defaultBundledChessAssetsDir())
    const notifications: Array<{ sessionId: string; notificationId: string }> = []
    let simulateRateLimit = false
    const service = new ChessService({
      store,
      engine: new FakeStockfishPool(async () => {
        throw new StockfishError("engine_unavailable", "absent")
      }),
      assets,
      notifySession: async (input) => {
        if (simulateRateLimit) {
          throw new Error("conflict: notification rate limit exceeded")
        }
        notifications.push({ sessionId: input.sessionId, notificationId: input.notificationId })
        return { inputId: `inp_${notifications.length}`, notificationId: input.notificationId, deduplicated: false }
      },
    })

    const game = await service.createGame({
      seats: {
        white: { kind: "agent", sessionId: "agent-w" },
        black: { kind: "agent", sessionId: "agent-b" },
      },
      autoBudget: 2,
    })
    expect(game.mode).toBe("agent_vs_agent")
    expect(notifications).toHaveLength(1)
    expect(notifications[0]!.sessionId).toBe("agent-w")

    // Move 1 (ply 1, autoPliesUsed = 1) -> notifies agent-b
    await service.playMove({ gameId: game.id, move: "e4", actorKind: "agent", actorSessionId: "agent-w" })
    expect(notifications).toHaveLength(2)
    expect(notifications[1]!.sessionId).toBe("agent-b")

    // Move 2 (ply 2, autoPliesUsed = 2 == autoBudget) -> autoPaused with budget_exhausted, no notify!
    const afterBudget = await service.playMove({ gameId: game.id, move: "e5", actorKind: "agent", actorSessionId: "agent-b" })
    expect(afterBudget.game.autoPaused).toBe(true)
    expect(afterBudget.game.autoPausedReason).toBe("budget_exhausted")
    expect(notifications).toHaveLength(2)

    // Step sends exactly one notification with incremented stepSeq while staying paused
    const stepped = await service.step(game.id)
    expect(stepped.autoPaused).toBe(true)
    expect(stepped.stepSeq).toBe(1)
    expect(notifications).toHaveLength(3)
    expect(notifications[2]!.notificationId).toBe(`chess:${game.id}:ply:2:step:1`)

    // Rate-limit conflict on Resume sets autoPausedReason = "rate_limited"
    simulateRateLimit = true
    const rateLimited = await service.resume(game.id, { resetBudget: true })
    expect(rateLimited.autoPaused).toBe(true)
    expect(rateLimited.autoPausedReason).toBe("rate_limited")
    db.close()
  })

  test("all 6 chess_* tools work end-to-end including content.store metadata and chess_history SQL stats", async () => {
    const { store, db } = makeDb()
    const assets = new ChessAssetCatalogLoader(defaultBundledChessAssetsDir())
    const storedCalls: Array<{ sessionId: string; mediaType: string; metadata?: Record<string, unknown>; byteLength: number }> = []
    const engine = new FakeStockfishPool(async (req) => ({
      fen: req.fen,
      bestMoveUci: "d2d4",
      bestMoveSan: "d4",
      depth: 14,
      lines: [
        { multipv: 1, depth: 14, score: { type: "cp", value: 35 }, pvUci: ["d2d4", "d7d5"], pvSan: ["d4", "d5"] },
      ],
    }))
    const service = new ChessService({
      store,
      engine,
      assets,
      storeContent: async (input) => {
        storedCalls.push({
          sessionId: input.sessionId,
          mediaType: input.mediaType,
          ...(input.metadata === undefined ? {} : { metadata: { ...input.metadata } }),
          byteLength: input.bytes.byteLength,
        })
        return {
          storedContentId: `sc_${storedCalls.length}`,
          contentId: `c_${storedCalls.length}`,
          mediaType: input.mediaType,
          byteLength: input.bytes.byteLength,
        }
      },
    })
    const handler = createChessToolHandler(service)
    const ac = new AbortController()

    // 1. chess_create_game with PGN + Opening/ECO headers
    const createdRes = await handler.execute(
      "chess_create_game",
      "sess-mentor",
      {
        title: "Sicilian Study",
        white: { kind: "human" },
        black: { kind: "agent" },
        pgn: '[Opening "Sicilian Defense"]\n[ECO "B20"]\n\n1. e4 c5 2. Nf3',
      },
      ac.signal,
    )
    expect(createdRes.outcome).toBe("success")
    const created = JSON.parse(createdRes.content).game
    expect(created.opening).toBe("Sicilian Defense")
    expect(created.eco).toBe("B20")
    expect(created.ply).toBe(3)

    // 2. chess_play_move
    const moveRes = await handler.execute(
      "chess_play_move",
      "sess-mentor",
      { gameId: created.id, move: "d6" },
      ac.signal,
    )
    expect(moveRes.outcome).toBe("success")
    expect(JSON.parse(moveRes.content).game.ply).toBe(4)

    // 3. chess_analyze
    const analyzeRes = await handler.execute(
      "chess_analyze",
      "sess-mentor",
      { gameId: created.id, ply: 4, multiPv: 1 },
      ac.signal,
    )
    expect(analyzeRes.outcome).toBe("success")
    expect(JSON.parse(analyzeRes.content).analysis.bestMoveUci).toBe("d2d4")

    // 4. chess_annotate
    const annRes = await handler.execute(
      "chess_annotate",
      "sess-mentor",
      {
        gameId: created.id,
        ply: 4,
        comment: "Solid Najdorf setup preparing a6 and Nf6.",
        glyph: "!",
        classification: "great",
        arrows: [{ from: "d2", to: "d4", color: "green" }],
      },
      ac.signal,
    )
    expect(annRes.outcome).toBe("success")

    // 5a. chess_render_snapshot for gameId+ply stores windowTarget metadata
    const snapGame = await handler.execute(
      "chess_render_snapshot",
      "sess-mentor",
      { gameId: created.id, ply: 4, showEvalBar: true },
      ac.signal,
    )
    expect(snapGame.outcome).toBe("success")
    const snapGameJson = JSON.parse(snapGame.content)
    expect(snapGameJson.markdown).toMatch(/^!\[.*\]\(content:\/\/sc_1\)$/)
    expect(storedCalls[0]?.metadata).toEqual({
      windowTarget: {
        kind: "builtin",
        app: "chess",
        ref: created.id,
        title: "Sicilian Study",
        focus: { ply: 4 },
      },
    })

    // 5b. chess_render_snapshot for standalone FEN omits windowTarget
    const snapFen = await handler.execute(
      "chess_render_snapshot",
      "sess-mentor",
      { fen: "8/8/8/4k3/8/8/4K3/4R3 w - - 0 1" },
      ac.signal,
    )
    expect(snapFen.outcome).toBe("success")
    expect(storedCalls[1]?.metadata).toEqual({})

    // 6. chess_history returns games, top openings, classification aggregates, and notable moves
    const histRes = await handler.execute(
      "chess_history",
      "sess-mentor",
      { includePgn: true, opening: "Sicilian" },
      ac.signal,
    )
    expect(histRes.outcome).toBe("success")
    const hist = JSON.parse(histRes.content)
    expect(hist.games).toHaveLength(1)
    expect(hist.games[0].pgn).toContain("e4")
    expect(hist.stats.topOpenings).toEqual([{ opening: "Sicilian Defense", eco: "B20", games: 1 }])
    expect(hist.stats.classifications.great).toBe(1)
    expect(hist.notableMoves).toHaveLength(1)
    db.close()
  })

  test("returns structured engine_unavailable and engine_busy errors cleanly", async () => {
    const { store, db } = makeDb()
    const assets = new ChessAssetCatalogLoader(defaultBundledChessAssetsDir())
    const unavailablePool = new StockfishPool({
      binaryPath: "/nonexistent/stockfish-binary-never-exists",
      threads: 1,
      hashMb: 16,
      maxMoveTimeMs: 500,
      maxDepth: 10,
      maxProcesses: 1,
      multiPvMax: 2,
    })
    const service = new ChessService({ store, engine: unavailablePool, assets })
    await expect(service.analyze({ fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1" })).rejects.toMatchObject({
      code: "engine_unavailable",
    })

    const busyEngine = {
      search: async () => {
        throw new StockfishError("engine_busy", "stockfish queue is full")
      },
      stop: () => {},
    } as unknown as StockfishPool
    const busyService = new ChessService({ store, engine: busyEngine, assets })
    await expect(busyService.analyze({ fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1" })).rejects.toMatchObject({
      code: "engine_busy",
    })
    db.close()
  })

  test("rejects malformed inputs, enforces fail-closed agent seat checks, preserves/resets PGN metadata, and maps snapshot store failures", async () => {
    const { store, db } = makeDb()
    const assets = new ChessAssetCatalogLoader(defaultBundledChessAssetsDir())
    const fakeEngine = {
      search: async () => ({
        fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
        bestMoveUci: "e2e4",
        bestMoveSan: "e4",
        depth: 10,
        lines: [{ multiPv: 1, depth: 10, score: { type: "cp", value: 25 }, pvUci: ["e2e4"], pvSan: ["e4"] }],
      }),
      stop: () => {},
    } as unknown as StockfishPool

    const service = new ChessService({
      store,
      engine: fakeEngine,
      assets,
      storeContent: async () => {
        throw new Error("harness observer websocket disconnected")
      },
    })

    // PGN header preservation on createGame and reset on importFen / headerless importPgn
    const created = await service.createGame({
      sessionId: "sess-a",
      seats: { white: { kind: "agent", sessionId: "sess-a" }, black: { kind: "human" } },
      pgn: `[Opening "French Defense"]\n[ECO "C00"]\n\n1. e4 e6 *`,
    })
    expect(created.opening).toBe("French Defense")
    expect(created.eco).toBe("C00")
    expect(created.pgn).toContain('[Opening "French Defense"]')
    expect(created.pgn).toContain('[ECO "C00"]')

    // Fail-closed agent seat check when actorSessionId is omitted
    await expect(
      service.playMove({ gameId: created.id, move: "d4", actorKind: "agent" }),
    ).rejects.toMatchObject({ code: "wrong_seat" })

    // Malformed inputs return ChessServiceError("invalid") rather than 500s
    await expect(service.analyze({ gameId: created.id, ply: 1.5 })).rejects.toMatchObject({ code: "invalid" })
    await expect(service.analyze({ gameId: created.id, ply: Number.NaN })).rejects.toMatchObject({ code: "invalid" })
    await expect(
      service.annotate({
        gameId: created.id,
        ply: 1,
        authorKind: "human",
        comment: "bad arrows",
        arrows: [null as unknown as { from: string; to: string }],
      }),
    ).rejects.toMatchObject({ code: "invalid" })
    await expect(
      service.annotate({
        gameId: created.id,
        ply: 1,
        authorKind: "human",
        comment: "bad highlights",
        highlights: [null as unknown as { square: string }],
      }),
    ).rejects.toMatchObject({ code: "invalid" })
    await expect(
      service.annotate({ gameId: created.id, ply: 1, authorKind: "human", comment: "float cp", evalCp: 12.5 }),
    ).rejects.toMatchObject({ code: "invalid" })
    await expect(
      service.annotate({ gameId: created.id, ply: 1, authorKind: "human", comment: "bad uci", bestMoveUci: "not-uci" }),
    ).rejects.toMatchObject({ code: "invalid" })
    await expect(
      service.createGame({
        seats: { white: { kind: "human" }, black: { kind: "human" } },
        pgn: `[SetUp "1"]\n[FEN "not-a-fen"]\n\n1. e4 *`,
      }),
    ).rejects.toMatchObject({ code: "invalid" })

    // importFen clears stale opening/eco
    const afterFen = await service.importFen(created.id, "8/8/8/4k3/8/8/4K3/4R3 w - - 0 1")
    expect(afterFen.opening).toBeNull()
    expect(afterFen.eco).toBeNull()

    // Disconnected storeContent maps to unavailable, and invalid badge rejects cleanly
    await expect(
      service.renderSnapshot("sess-a", {
        fen: "8/8/8/4k3/8/8/4K3/4R3 w - - 0 1",
        badge: { square: "e1", glyph: "!" },
      }),
    ).rejects.toMatchObject({ code: "unavailable" })
    await expect(
      service.renderSnapshot("sess-a", {
        fen: "8/8/8/4k3/8/8/4K3/4R3 w - - 0 1",
        badge: { square: "z9", glyph: "!" },
      }),
    ).rejects.toMatchObject({ code: "invalid" })

    db.close()
  })

  test("preserves in-flight engine moves across concurrent annotate, guards analyze against takeback races, and reschedules engine turns on takeback/import", async () => {
    const { store, db } = makeDb()
    const broadcasts: Array<ChessBroadcastEvent> = []
    const assets = new ChessAssetCatalogLoader(defaultBundledChessAssetsDir())
    let releaseEngineTurn: (() => void) | null = null
    let releaseAnalyze: () => void = () => {}
    let analyzeStarted = false
    let searchCalls = 0
    const engine = new FakeStockfishPool(async (req) => {
      searchCalls++
      if (req.operation === "analyze") {
        await new Promise<void>((resolve) => {
          releaseAnalyze = resolve
          analyzeStarted = true
        })
        return {
          fen: req.fen,
          bestMoveUci: "e7e5",
          bestMoveSan: "e5",
          depth: 10,
          lines: [{ multipv: 1, depth: 10, score: { type: "cp", value: 999 }, pvUci: ["e7e5"], pvSan: ["e5"] }],
        }
      }
      if (releaseEngineTurn !== null || req.fen.includes("4P3")) {
        // Hold first engine reply after 1. e4 so annotate() runs concurrently
        if (req.fen.includes("4P3") && releaseEngineTurn === null) {
          await new Promise<void>((resolve) => {
            releaseEngineTurn = resolve
          })
          return {
            fen: req.fen,
            bestMoveUci: "e7e5",
            bestMoveSan: "e5",
            depth: 8,
            lines: [{ multipv: 1, depth: 8, score: { type: "cp", value: 15 }, pvUci: ["e7e5"], pvSan: ["e5"] }],
          }
        }
      }
      // White opening move or engine reply for Black-human tests
      const uci = req.fen.includes(" b ") ? "e7e5" : "e2e4"
      return {
        fen: req.fen,
        bestMoveUci: uci,
        bestMoveSan: uci === "e2e4" ? "e4" : "e5",
        depth: 8,
        lines: [{ multipv: 1, depth: 8, score: { type: "cp", value: 20 }, pvUci: [uci], pvSan: [uci === "e2e4" ? "e4" : "e5"] }],
      }
    })
    const service = new ChessService({
      store,
      engine,
      assets,
      broadcast: (ev) => broadcasts.push(ev),
    })

    // 1. Concurrent annotate() during an in-flight Stockfish turn must NOT drop the engine move
    const game1 = await service.createGame({
      seats: { white: { kind: "human" }, black: { kind: "engine" } },
    })
    await service.playMove({ gameId: game1.id, move: "e4", actorKind: "human" })
    expect(releaseEngineTurn).not.toBeNull()
    await service.annotate({ gameId: game1.id, ply: 1, authorKind: "agent", comment: "Solid center opening" })
    releaseEngineTurn!()
    await service.waitForEngine(game1.id)
    const afterConcurrentAnnotate = service.getGame(game1.id)
    expect(afterConcurrentAnnotate.ply).toBe(2)
    expect(afterConcurrentAnnotate.moves.map((m) => m.san)).toEqual(["e4", "e5"])
    expect(broadcasts.some((b) => b.gameId === game1.id && b.reason === "engine_move")).toBe(true)

    // 2. takeback + replacement move during in-flight analyze() must NOT overwrite the new move's eval
    const game2 = await service.createGame({
      seats: { white: { kind: "human" }, black: { kind: "human" } },
    })
    await service.playMove({ gameId: game2.id, move: "e4", actorKind: "human" })
    const analyzePromise = service.analyze({ gameId: game2.id, ply: 1, recordEval: true })
    while (!analyzeStarted) await Bun.sleep(5)
    await service.takeback(game2.id, 1)
    await service.playMove({ gameId: game2.id, move: "d4", actorKind: "human" })
    releaseAnalyze()
    await analyzePromise
    const afterRace = service.getGame(game2.id)
    expect(afterRace.moves[0]?.san).toBe("d4")
    expect(afterRace.moves[0]?.evalCp).toBeNull()
    expect(afterRace.moves[0]?.bestMoveUci).toBeNull()

    // 3. Black-human vs White-engine takeback at ply 1 reschedules White engine move (no deadlock)
    const game3 = await service.createGame({
      seats: { white: { kind: "engine" }, black: { kind: "human" } },
    })
    await service.waitForEngine(game3.id)
    expect(service.getGame(game3.id).ply).toBe(1)
    const beforeTakebackCalls = searchCalls
    await service.takeback(game3.id)
    await service.waitForEngine(game3.id)
    expect(searchCalls).toBeGreaterThan(beforeTakebackCalls)
    expect(service.getGame(game3.id).ply).toBe(1)
    expect(service.getGame(game3.id).turn).toBe("b")

    // 4. importFen and importPgn landing on an engine turn in human_vs_engine reschedule engine move
    const beforeImportFenCalls = searchCalls
    await service.importFen(game3.id, "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1")
    await service.waitForEngine(game3.id)
    expect(searchCalls).toBeGreaterThan(beforeImportFenCalls)
    expect(service.getGame(game3.id).ply).toBe(1)

    const beforeImportPgnCalls = searchCalls
    await service.importPgn(game3.id, "1. d4 d5")
    await service.waitForEngine(game3.id)
    expect(searchCalls).toBeGreaterThan(beforeImportPgnCalls)
    expect(service.getGame(game3.id).ply).toBe(3)

    // 5. resign updates PGN result header
    const resigned = await service.resign(game3.id, "black")
    expect(resigned.pgn).toContain('[Result "1-0"]')

    db.close()
  })
})
