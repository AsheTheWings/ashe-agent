import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DEFAULT_CHESS_FEN } from "../src/shared/types.ts"
import { StockfishError, StockfishPool } from "../src/server/stockfish.ts"

const tempDirs: Array<string> = []

/** Writes a deterministic executable fake-UCI child process script in a temp directory. */
const createFakeUciEngine = (options: {
  readonly delayMs?: number
  readonly crashFirstGo?: boolean
  readonly ignoreStop?: boolean
  readonly stallSecondIsReady?: boolean
  readonly ignoreSigterm?: boolean
  readonly pvUci?: string
  readonly scoreCp?: number
  readonly pidFile?: string
} = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "ashe-fake-uci-"))
  tempDirs.push(dir)
  const scriptPath = join(dir, "fake-stockfish.sh")
  const flagPath = join(dir, "crashed-once")
  const readyFlagPath = join(dir, "stalled-ready-once")
  const delaySec = ((options.delayMs ?? 15) / 1000).toFixed(3)
  const pvUci = options.pvUci ?? "e2e4 e7e5"
  const bestUci = pvUci.split(" ")[0] ?? "e2e4"
  const scoreCp = options.scoreCp ?? 32
  const script = `#!/usr/bin/env bash
set -u
${options.ignoreSigterm ? "trap '' TERM" : ""}
${options.pidFile ? `echo "$$" > "${options.pidFile}"` : ""}
last_elo=""
last_multipv="1"
ready_count=0
while IFS= read -r line; do
  case "$line" in
    uci)
      echo "id name FakeStockfish 19"
      echo "option name Threads type spin default 1 min 1 max 64"
      echo "option name Hash type spin default 16 min 1 max 2048"
      echo "option name UCI_LimitStrength type check default false"
      echo "option name UCI_Elo type spin default 1320 min 1320 max 3190"
      echo "option name Skill Level type spin default 20 min 0 max 20"
      echo "option name MultiPV type spin default 1 min 1 max 500"
      echo "uciok"
      ;;
    isready)
      ready_count=$((ready_count + 1))
      if [ "${options.stallSecondIsReady ? "1" : "0"}" = "1" ] && [ "$ready_count" -ge 2 ] && [ ! -f "${readyFlagPath}" ]; then
        touch "${readyFlagPath}"
        sleep 30
      fi
      echo "readyok"
      ;;
    "setoption name UCI_Elo value "*)
      last_elo="\${line#setoption name UCI_Elo value }"
      echo "$last_elo" > "${dir}/last-elo.txt"
      ;;
    "setoption name MultiPV value "*)
      last_multipv="\${line#setoption name MultiPV value }"
      ;;
    go*)
      if [ "${options.crashFirstGo ? "1" : "0"}" = "1" ] && [ ! -f "${flagPath}" ]; then
        touch "${flagPath}"
        echo "info string CRITICAL ERROR: simulated crash"
        exit 2
      fi
      sleep ${delaySec}
      echo "info depth 10 multipv 1 score cp ${scoreCp} pv ${pvUci}"
      if [ "$last_multipv" -ge 2 ] 2>/dev/null; then
        echo "info depth 10 multipv 2 score cp 18 pv d2d4 d7d5"
      fi
      echo "bestmove ${bestUci}"
      ;;
    stop)
      if [ "${options.ignoreStop ? "1" : "0"}" = "0" ]; then
        echo "bestmove ${bestUci}"
      fi
      ;;
    quit)
      if [ "${options.ignoreSigterm ? "1" : "0"}" = "0" ]; then
        exit 0
      fi
      ;;
  esac
done
${options.ignoreSigterm ? "sleep 30" : ""}
`
  writeFileSync(scriptPath, script, "utf8")
  chmodSync(scriptPath, 0o755)
  return { dir, scriptPath, readyFlagPath }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("StockfishPool bounded UCI child-process pool (integration)", () => {
  test("handshakes, clamps UCI_Elo to reported bounds, runs MultiPV analysis, and reuses worker", async () => {
    const { dir, scriptPath } = createFakeUciEngine({ delayMs: 10 })
    const pool = new StockfishPool({
      binaryPath: scriptPath,
      threads: 2,
      hashMb: 32,
      maxMoveTimeMs: 2000,
      maxDepth: 16,
      maxProcesses: 1,
      multiPvMax: 2,
    })
    try {
      const res = await pool.search({
        fen: DEFAULT_CHESS_FEN,
        operation: "analyze",
        multiPv: 5, // clamped to multiPvMax=2
        engine: { elo: 500 }, // clamped to engine min 1320
      })
      expect(res.bestMoveUci).toBe("e2e4")
      expect(res.bestMoveSan).toBe("e4")
      expect(res.lines).toHaveLength(2)
      expect(res.lines[0]?.pvSan).toEqual(["e4", "e5"])
      expect(res.lines[1]?.pvSan).toEqual(["d4", "d5"])
      expect((await Bun.file(join(dir, "last-elo.txt")).text()).trim()).toBe("1320")
    } finally {
      pool.stop()
    }
  })

  test("enforces bounded queue ceiling with engine_busy and cancels cleanly on abort", async () => {
    const { scriptPath } = createFakeUciEngine({ delayMs: 250 })
    const pool = new StockfishPool({
      binaryPath: scriptPath,
      threads: 1,
      hashMb: 16,
      maxMoveTimeMs: 2000,
      maxDepth: 12,
      maxProcesses: 1,
      multiPvMax: 1,
      maxQueue: 1,
    })
    try {
      const ac1 = new AbortController()
      const p1 = pool.search({ fen: DEFAULT_CHESS_FEN, operation: "bestmove", signal: ac1.signal })
      const p2 = pool.search({ fen: DEFAULT_CHESS_FEN, operation: "bestmove" })
      await expect(pool.search({ fen: DEFAULT_CHESS_FEN, operation: "bestmove" })).rejects.toMatchObject({
        code: "engine_busy",
      })
      ac1.abort()
      await expect(p1).rejects.toMatchObject({ code: "canceled" })
      const r2 = await p2
      expect(r2.bestMoveUci).toBe("e2e4")
    } finally {
      pool.stop()
    }
  })

  test("recovers cleanly and respawns a fresh worker after unexpected child crash / CRITICAL ERROR", async () => {
    const { scriptPath } = createFakeUciEngine({ delayMs: 10, crashFirstGo: true })
    const pool = new StockfishPool({
      binaryPath: scriptPath,
      threads: 1,
      hashMb: 16,
      maxMoveTimeMs: 2000,
      maxDepth: 12,
      maxProcesses: 1,
      multiPvMax: 1,
    })
    try {
      await expect(pool.search({ fen: DEFAULT_CHESS_FEN, operation: "bestmove" })).rejects.toBeInstanceOf(StockfishError)
      const recovered = await pool.search({ fen: DEFAULT_CHESS_FEN, operation: "bestmove" })
      expect(recovered.bestMoveUci).toBe("e2e4")
    } finally {
      pool.stop()
    }
  })

  test("replays non-empty moves for White-POV score sign and SAN conversion, and rejects directory binary paths", async () => {
    const { dir, scriptPath } = createFakeUciEngine({ delayMs: 10, pvUci: "e7e5 g1f3", scoreCp: 45 })
    const dirPool = new StockfishPool({
      binaryPath: dir,
      threads: 1,
      hashMb: 16,
      maxMoveTimeMs: 1000,
      maxDepth: 10,
      maxProcesses: 1,
      multiPvMax: 1,
    })
    await expect(dirPool.search({ fen: DEFAULT_CHESS_FEN, operation: "bestmove" })).rejects.toMatchObject({
      code: "engine_unavailable",
    })
    dirPool.stop()

    const pool = new StockfishPool({
      binaryPath: scriptPath,
      threads: 1,
      hashMb: 16,
      maxMoveTimeMs: 2000,
      maxDepth: 12,
      maxProcesses: 1,
      multiPvMax: 1,
    })
    try {
      const res = await pool.search({
        fen: DEFAULT_CHESS_FEN,
        moves: ["e2e4"],
        operation: "analyze",
      })
      expect(res.bestMoveUci).toBe("e7e5")
      expect(res.bestMoveSan).toBe("e5")
      expect(res.lines[0]?.pvSan).toEqual(["e5", "Nf3"])
      // Black to move after 1. e4, so +45 cp from engine POV is -45 cp from White POV.
      expect(res.lines[0]?.score).toEqual({ type: "cp", value: -45 })

      await expect(
        pool.search({ fen: DEFAULT_CHESS_FEN, moves: ["e2e5"], operation: "analyze" }),
      ).rejects.toMatchObject({ code: "invalid" })
    } finally {
      pool.stop()
    }
  })

  test("terminates dirty worker on pre-search isready abort and falls back to SIGKILL when SIGTERM is ignored", async () => {
    const { scriptPath: stallScript, readyFlagPath } = createFakeUciEngine({ delayMs: 10, stallSecondIsReady: true })
    const stallPool = new StockfishPool({
      binaryPath: stallScript,
      threads: 1,
      hashMb: 16,
      maxMoveTimeMs: 2000,
      maxDepth: 12,
      maxProcesses: 1,
      multiPvMax: 1,
    })
    try {
      const ac = new AbortController()
      const stalledSearch = stallPool.search({ fen: DEFAULT_CHESS_FEN, operation: "bestmove", signal: ac.signal })
      const waitDeadline = Date.now() + 3_000
      while (!(await Bun.file(readyFlagPath).exists())) {
        if (Date.now() > waitDeadline) throw new Error("fake UCI never reached pre-search isready stall")
        await Bun.sleep(10)
      }
      ac.abort()
      await expect(stalledSearch).rejects.toMatchObject({ code: "canceled" })
      const next = await stallPool.search({ fen: DEFAULT_CHESS_FEN, operation: "bestmove" })
      expect(next.bestMoveUci).toBe("e2e4")
    } finally {
      stallPool.stop()
    }

    const pidDir = mkdtempSync(join(tmpdir(), "ashe-sigkill-uci-"))
    tempDirs.push(pidDir)
    const pidFile = join(pidDir, "worker.pid")
    const { scriptPath: stubbornScript } = createFakeUciEngine({ delayMs: 10, ignoreSigterm: true, pidFile })
    const stubbornPool = new StockfishPool({
      binaryPath: stubbornScript,
      threads: 1,
      hashMb: 16,
      maxMoveTimeMs: 2000,
      maxDepth: 12,
      maxProcesses: 1,
      multiPvMax: 1,
    })
    const res = await stubbornPool.search({ fen: DEFAULT_CHESS_FEN, operation: "bestmove" })
    expect(res.bestMoveUci).toBe("e2e4")
    const pid = Number((await Bun.file(pidFile).text()).trim())
    expect(Number.isInteger(pid) && pid > 0).toBe(true)

    stubbornPool.stop()
    const deadline = Date.now() + 2_000
    let alive = true
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0)
        await Bun.sleep(25)
      } catch {
        alive = false
        break
      }
    }
    expect(alive).toBe(false)
  })
})
