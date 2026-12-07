import { spawn, type ChildProcess } from "node:child_process"
import { accessSync, constants, statSync } from "node:fs"
import { Chess } from "chess.js"
import {
  endChessSpan as endSpan,
  recordChessDuration as recordDuration,
  startChessSpan as startSpan,
  type ChessErrorClass as ErrorClass,
} from "./signals.ts"
import type { ChessAnalysisResult, ChessColor, ChessEngineConfig, ChessPvLine } from "../shared/types.ts"
import {
  clampSkillLevel,
  clampUciElo,
  DEFAULT_SKILL_LEVEL_BOUNDS,
  DEFAULT_UCI_ELO_BOUNDS,
  parseBestMove,
  parseUciInfo,
  parseUciSpinOption,
  pvUciToSan,
  validateFenForUci,
  validateUciMoves,
  type ParsedUciInfo,
  type UciOptionBounds,
} from "./uci.ts"

export type StockfishErrorCode =
  | "engine_unavailable"
  | "engine_busy"
  | "engine_timeout"
  | "engine_failed"
  | "canceled"
  | "invalid"

export class StockfishError extends Error {
  constructor(
    readonly code: StockfishErrorCode,
    message: string,
  ) {
    super(message)
    this.name = "StockfishError"
  }
}

export type StockfishPoolOptions = {
  readonly binaryPath: string | null
  readonly threads: number
  readonly hashMb: number
  readonly maxMoveTimeMs: number
  readonly maxDepth: number
  readonly maxProcesses: number
  readonly multiPvMax: number
  readonly maxQueue?: number
  readonly handshakeTimeoutMs?: number
}

export type StockfishSearchRequest = {
  readonly fen: string
  readonly moves?: ReadonlyArray<string>
  readonly operation: "bestmove" | "analyze"
  readonly depth?: number | null
  readonly moveTimeMs?: number | null
  readonly multiPv?: number | null
  readonly engine?: ChessEngineConfig | null
  readonly signal?: AbortSignal
}

const isExecutable = (path: string): boolean => {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

const killProcessGroup = (pid: number | undefined, signal: NodeJS.Signals) => {
  if (pid === undefined || pid <= 0) return
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {}
  }
}

class UciWorker {
  readonly child: ChildProcess
  private buffer = ""
  private dead = false
  private processExited = false
  private readonly lineListeners = new Set<(line: string) => void>()
  private readonly exitListeners = new Set<(reason: string) => void>()
  eloBounds: UciOptionBounds = DEFAULT_UCI_ELO_BOUNDS
  skillBounds: UciOptionBounds = DEFAULT_SKILL_LEVEL_BOUNDS
  hasLimitStrength = false
  hasMultiPv = false
  lastLimitStrength: boolean | null = null
  lastElo: number | null = null
  lastSkill: number | null = null
  lastMultiPv: number | null = null

  constructor(binary: string) {
    this.child = spawn(binary, [], {
      stdio: ["pipe", "pipe", "ignore"],
      detached: true,
    })
    this.child.stdin!.on("error", () => {})
    this.child.stdout!.setEncoding("utf8")
    this.child.stdout!.on("data", (chunk: string) => {
      this.buffer += chunk
      for (;;) {
        const idx = this.buffer.indexOf("\n")
        if (idx === -1) break
        const line = this.buffer.slice(0, idx).replace(/\r$/, "")
        this.buffer = this.buffer.slice(idx + 1)
        for (const listener of [...this.lineListeners]) listener(line)
      }
    })
    const childEvents = this.child as unknown as {
      on(event: "error", listener: (error: Error) => void): void
      on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void
    }
    childEvents.on("error", (error) => {
      this.processExited = true
      this.markDead(`process error: ${error.message}`)
    })
    childEvents.on("exit", (code, sig) => {
      this.processExited = true
      this.markDead(`process exited (code=${code ?? "null"}, signal=${sig ?? "null"})`)
    })
  }

  isDead(): boolean {
    return this.dead || this.processExited || this.child.exitCode !== null || this.child.signalCode !== null
  }

  private markDead(reason: string) {
    if (this.dead) return
    this.dead = true
    for (const listener of [...this.exitListeners]) listener(reason)
    this.exitListeners.clear()
    this.lineListeners.clear()
  }

  send(command: string) {
    if (this.isDead()) throw new StockfishError("engine_failed", "Stockfish worker is no longer running")
    if (/[\r\n\0]/.test(command)) {
      throw new StockfishError("invalid", "UCI command contains forbidden control characters")
    }
    this.child.stdin!.write(`${command}\n`)
  }

  onLine(listener: (line: string) => void): () => void {
    this.lineListeners.add(listener)
    return () => this.lineListeners.delete(listener)
  }

  onExit(listener: (reason: string) => void): () => void {
    this.exitListeners.add(listener)
    return () => this.exitListeners.delete(listener)
  }

  waitFor(predicate: (line: string) => boolean, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.isDead()) return Promise.reject(new StockfishError("engine_failed", "Stockfish worker exited unexpectedly"))
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        clearTimeout(timer)
        offLine()
        offExit()
        if (signal !== undefined) signal.removeEventListener("abort", onAbort)
      }
      const finish = (err?: Error) => {
        if (settled) return
        settled = true
        cleanup()
        if (err !== undefined) reject(err)
        else resolve()
      }
      const onAbort = () => finish(new StockfishError("canceled", "Stockfish operation was canceled"))
      const timer = setTimeout(
        () => finish(new StockfishError("engine_timeout", `Stockfish did not respond within ${timeoutMs} ms`)),
        timeoutMs,
      )
      const offLine = this.onLine((line) => {
        if (predicate(line)) finish()
      })
      const offExit = this.onExit((reason) => finish(new StockfishError("engine_failed", reason)))
      if (signal !== undefined) {
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener("abort", onAbort, { once: true })
      }
    })
  }

  async handshake(threads: number, hashMb: number, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const offLine = this.onLine((line) => {
      const trimmed = line.trim()
      if (/^option\s+name\s+UCI_LimitStrength\b/.test(trimmed)) {
        this.hasLimitStrength = true
        return
      }
      const spin = parseUciSpinOption(trimmed)
      if (spin === null) return
      if (spin.name === "UCI_Elo") this.eloBounds = spin.bounds
      else if (spin.name === "Skill Level") this.skillBounds = spin.bounds
      else if (spin.name === "MultiPV") this.hasMultiPv = true
    })
    try {
      this.send("uci")
      await this.waitFor((line) => line.trim() === "uciok", timeoutMs, signal)
    } finally {
      offLine()
    }
    this.send(`setoption name Threads value ${Math.max(1, Math.round(threads))}`)
    this.send(`setoption name Hash value ${Math.max(1, Math.round(hashMb))}`)
    this.send("isready")
    await this.waitFor((line) => line.trim() === "readyok", timeoutMs, signal)
  }

  terminate() {
    const pid = this.child.pid
    if (!this.processExited && this.child.exitCode === null && this.child.signalCode === null) {
      try {
        this.child.stdin!.write("quit\n")
      } catch {}
      killProcessGroup(pid, "SIGTERM")
      setTimeout(() => {
        if (!this.processExited && this.child.exitCode === null && this.child.signalCode === null) {
          killProcessGroup(pid, "SIGKILL")
        }
      }, 150).unref?.()
    }
    this.markDead("terminated")
  }
}

type QueuedJob = {
  readonly request: StockfishSearchRequest
  readonly resolve: (worker: UciWorker) => void
  readonly reject: (error: Error) => void
  readonly onAbort?: () => void
}

/**
 * Bounded pool of native Stockfish UCI child processes.
 * Resolves one uniform binary path (`binaryPath` ?? `stockfish` on `PATH`),
 * validates every FEN and UCI move list before stdin writes, enforces depth/time/
 * process/queue ceilings, and recovers cleanly on cancel, timeout, or unexpected exit.
 */
export class StockfishPool {
  private readonly idle: Array<UciWorker> = []
  private readonly active = new Set<UciWorker>()
  private readonly queue: Array<QueuedJob> = []
  private readonly maxQueue: number
  private readonly handshakeTimeoutMs: number
  private stopped = false

  constructor(private readonly options: StockfishPoolOptions) {
    this.maxQueue = options.maxQueue ?? Math.max(4, options.maxProcesses * 4)
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 5_000
  }

  resolveBinary(): string | null {
    if (this.options.binaryPath !== null) {
      return isExecutable(this.options.binaryPath) ? this.options.binaryPath : null
    }
    const found = Bun.which("stockfish")
    return found !== null && isExecutable(found) ? found : null
  }

  isAvailable(): boolean {
    return this.resolveBinary() !== null
  }

  stop(): void {
    this.stopped = true
    while (this.queue.length > 0) {
      const job = this.queue.shift()!
      if (job.onAbort !== undefined && job.request.signal !== undefined) {
        job.request.signal.removeEventListener("abort", job.onAbort)
      }
      job.reject(new StockfishError("canceled", "Stockfish pool is shutting down"))
    }
    for (const worker of [...this.idle, ...this.active]) {
      worker.terminate()
    }
    this.idle.length = 0
    this.active.clear()
  }

  async search(request: StockfishSearchRequest): Promise<ChessAnalysisResult> {
    const started = performance.now()
    const span = startSpan(
      "ashe_agent.chess.engine",
      { "ashe_agent.chess.engine.operation": request.operation },
    )

    const recordAndFinish = (
      outcome: "ok" | "unavailable" | "busy" | "timeout" | "canceled" | "failed",
      errorClass?: ErrorClass,
    ) => {
      const durationSec = (performance.now() - started) / 1000
      recordDuration("ashe_agent.chess.engine.duration", durationSec, {
        "ashe_agent.chess.engine.operation": request.operation,
        "ashe_agent.chess.engine.outcome": outcome,
      })
      endSpan(span, { "ashe_agent.chess.engine.outcome": outcome }, errorClass)
    }

    if (this.stopped) {
      recordAndFinish("canceled", "canceled")
      throw new StockfishError("canceled", "Stockfish pool is stopped")
    }
    if (request.signal?.aborted) {
      recordAndFinish("canceled", "canceled")
      throw new StockfishError("canceled", "Stockfish search was canceled")
    }

    const fenCheck = validateFenForUci(request.fen)
    if (!fenCheck.ok) {
      recordAndFinish("failed", "invalid_input")
      throw new StockfishError("invalid", fenCheck.message)
    }
    const movesCheck = validateUciMoves(request.moves ?? [])
    if (!movesCheck.ok) {
      recordAndFinish("failed", "invalid_input")
      throw new StockfishError("invalid", movesCheck.message)
    }

    let effectiveFen = fenCheck.normalized
    let effectiveTurn: ChessColor = fenCheck.turn
    if (movesCheck.moves.length > 0) {
      try {
        const chess = new Chess(fenCheck.normalized)
        for (const uci of movesCheck.moves) {
          const from = uci.slice(0, 2)
          const to = uci.slice(2, 4)
          const promotion = uci.length === 5 ? uci[4] : undefined
          const applied = chess.move(promotion === undefined ? { from, to } : { from, to, promotion })
          if (applied === null) {
            recordAndFinish("failed", "invalid_input")
            throw new StockfishError("invalid", `illegal UCI move ${uci} from position`)
          }
        }
        effectiveFen = chess.fen()
        effectiveTurn = chess.turn()
      } catch (error) {
        if (error instanceof StockfishError) throw error
        recordAndFinish("failed", "invalid_input")
        throw new StockfishError(
          "invalid",
          `illegal UCI move sequence: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }

    const binary = this.resolveBinary()
    if (binary === null) {
      recordAndFinish("unavailable", "engine_unavailable")
      throw new StockfishError(
        "engine_unavailable",
        "Stockfish engine is not installed or executable on this host",
      )
    }

    try {
      const result = await this.enqueueAndRun(
        binary,
        {
          ...request,
          fen: fenCheck.normalized,
          moves: movesCheck.moves,
        },
        effectiveFen,
        effectiveTurn,
      )
      recordAndFinish("ok")
      return result
    } catch (error) {
      if (error instanceof StockfishError) {
        if (error.code === "engine_unavailable") recordAndFinish("unavailable", "engine_unavailable")
        else if (error.code === "engine_busy") recordAndFinish("busy", "engine_busy")
        else if (error.code === "engine_timeout") recordAndFinish("timeout", "engine_timeout")
        else if (error.code === "canceled") recordAndFinish("canceled", "canceled")
        else if (error.code === "invalid") recordAndFinish("failed", "invalid_input")
        else recordAndFinish("failed", "engine_failed")
      } else {
        recordAndFinish("failed", "engine_failed")
      }
      throw error
    }
  }

  private async enqueueAndRun(
    binary: string,
    request: StockfishSearchRequest,
    effectiveFen: string,
    effectiveTurn: ChessColor,
  ): Promise<ChessAnalysisResult> {
    const worker = await this.acquireWorker(binary, request)
    try {
      return await this.runSearchOnWorker(worker, request, effectiveFen, effectiveTurn)
    } catch (error) {
      worker.terminate()
      throw error
    } finally {
      this.releaseWorker(worker)
    }
  }

  private async acquireWorker(binary: string, request: StockfishSearchRequest): Promise<UciWorker> {
    while (this.idle.length > 0) {
      const candidate = this.idle.pop()!
      if (!candidate.isDead()) {
        this.active.add(candidate)
        return candidate
      }
    }
    if (this.active.size < this.options.maxProcesses) {
      const worker = new UciWorker(binary)
      this.active.add(worker)
      try {
        await worker.handshake(this.options.threads, this.options.hashMb, this.handshakeTimeoutMs, request.signal)
        return worker
      } catch (error) {
        this.active.delete(worker)
        worker.terminate()
        this.pumpQueue()
        throw error
      }
    }
    if (this.queue.length >= this.maxQueue) {
      throw new StockfishError("engine_busy", "Stockfish engine queue is saturated; try again shortly")
    }
    return await new Promise<UciWorker>((resolve, reject) => {
      const job: QueuedJob = {
        request,
        resolve,
        reject,
        ...(request.signal === undefined
          ? {}
          : {
              onAbort: () => {
                const idx = this.queue.indexOf(job)
                if (idx !== -1) this.queue.splice(idx, 1)
                reject(new StockfishError("canceled", "Stockfish search was canceled while queued"))
              },
            }),
      }
      if (request.signal !== undefined && job.onAbort !== undefined) {
        request.signal.addEventListener("abort", job.onAbort, { once: true })
      }
      this.queue.push(job)
    })
  }

  private releaseWorker(worker: UciWorker) {
    this.active.delete(worker)
    if (this.stopped || worker.isDead()) {
      worker.terminate()
    } else if (this.idle.length + this.active.size < this.options.maxProcesses) {
      this.idle.push(worker)
    } else {
      worker.terminate()
    }
    this.pumpQueue()
  }

  private pumpQueue() {
    if (this.stopped || this.queue.length === 0) return
    if (this.active.size >= this.options.maxProcesses && this.idle.length === 0) return
    const next = this.queue.shift()!
    if (next.onAbort !== undefined && next.request.signal !== undefined) {
      next.request.signal.removeEventListener("abort", next.onAbort)
    }
    if (next.request.signal?.aborted) {
      next.reject(new StockfishError("canceled", "Stockfish search was canceled while queued"))
      this.pumpQueue()
      return
    }
    const binary = this.resolveBinary()
    if (binary === null) {
      next.reject(new StockfishError("engine_unavailable", "Stockfish binary is unavailable"))
      this.pumpQueue()
      return
    }
    void (async () => {
      try {
        let worker: UciWorker | null = null
        while (this.idle.length > 0) {
          const candidate = this.idle.pop()!
          if (!candidate.isDead()) {
            worker = candidate
            break
          }
        }
        if (worker === null) {
          worker = new UciWorker(binary)
          this.active.add(worker)
          try {
            await worker.handshake(this.options.threads, this.options.hashMb, this.handshakeTimeoutMs, next.request.signal)
          } catch (error) {
            this.active.delete(worker)
            worker.terminate()
            throw error
          }
        } else {
          this.active.add(worker)
        }
        if (next.request.signal?.aborted) {
          this.releaseWorker(worker)
          next.reject(new StockfishError("canceled", "Stockfish search was canceled while queued"))
          return
        }
        next.resolve(worker)
      } catch (error) {
        next.reject(error instanceof Error ? error : new StockfishError("engine_failed", String(error)))
        this.pumpQueue()
      }
    })()
  }

  private async runSearchOnWorker(
    worker: UciWorker,
    request: StockfishSearchRequest,
    effectiveFen: string,
    turn: ChessColor,
  ): Promise<ChessAnalysisResult> {
    const requestedTime =
      request.moveTimeMs ?? request.engine?.moveTimeMs ?? this.options.maxMoveTimeMs
    const moveTimeMs = Math.max(20, Math.min(Math.round(requestedTime), this.options.maxMoveTimeMs))
    const requestedDepth =
      request.depth ?? request.engine?.depth ?? this.options.maxDepth
    const depth = Math.max(1, Math.min(Math.round(requestedDepth), this.options.maxDepth))
    const multiPv = Math.max(
      1,
      Math.min(Math.round(request.multiPv ?? 1), this.options.multiPvMax),
    )

    const elo = request.engine?.elo ?? null
    const skill = request.engine?.skillLevel ?? null
    const limitStrength = elo !== null

    if (worker.hasLimitStrength && worker.lastLimitStrength !== limitStrength) {
      worker.send(`setoption name UCI_LimitStrength value ${limitStrength ? "true" : "false"}`)
      worker.lastLimitStrength = limitStrength
    }
    if (limitStrength) {
      const clampedElo = clampUciElo(elo, worker.eloBounds)
      if (worker.lastElo !== clampedElo) {
        worker.send(`setoption name UCI_Elo value ${clampedElo}`)
        worker.lastElo = clampedElo
      }
    } else if (skill !== null) {
      const clampedSkill = clampSkillLevel(skill, worker.skillBounds)
      if (worker.lastSkill !== clampedSkill) {
        worker.send(`setoption name Skill Level value ${clampedSkill}`)
        worker.lastSkill = clampedSkill
      }
    } else if (worker.lastSkill !== null && worker.lastSkill !== worker.skillBounds.max) {
      worker.send(`setoption name Skill Level value ${worker.skillBounds.max}`)
      worker.lastSkill = worker.skillBounds.max
    }

    if (worker.hasMultiPv && worker.lastMultiPv !== multiPv) {
      worker.send(`setoption name MultiPV value ${multiPv}`)
      worker.lastMultiPv = multiPv
    }

    worker.send("isready")
    await worker.waitFor((line) => line.trim() === "readyok", this.handshakeTimeoutMs, request.signal)

    const movesSuffix =
      request.moves !== undefined && request.moves.length > 0 ? ` moves ${request.moves.join(" ")}` : ""
    worker.send(`position fen ${request.fen}${movesSuffix}`)

    const pvByIndex = new Map<number, ParsedUciInfo>()
    const wallTimeoutMs = moveTimeMs + 2_500

    const bestMoveUci = await new Promise<string | null>((resolve, reject) => {
      let settled = false
      let stopping = false
      let stopFallbackTimer: ReturnType<typeof setTimeout> | null = null

      const cleanup = () => {
        clearTimeout(wallTimer)
        if (stopFallbackTimer !== null) clearTimeout(stopFallbackTimer)
        offLine()
        offExit()
        if (request.signal !== undefined) request.signal.removeEventListener("abort", onAbort)
      }

      const failAndStop = (error: StockfishError) => {
        if (settled) return
        settled = true
        cleanup()
        if (!stopping && !worker.isDead()) {
          stopping = true
          try {
            worker.send("stop")
          } catch {}
        }
        worker.terminate()
        reject(error)
      }

      const onAbort = () => failAndStop(new StockfishError("canceled", "Stockfish search was canceled"))

      const wallTimer = setTimeout(() => {
        if (settled) return
        stopping = true
        try {
          if (!worker.isDead()) worker.send("stop")
        } catch {}
        stopFallbackTimer = setTimeout(() => {
          failAndStop(new StockfishError("engine_timeout", `Stockfish search timed out after ${moveTimeMs} ms`))
        }, 250)
      }, wallTimeoutMs)

      const offLine = worker.onLine((line) => {
        if (line.includes("CRITICAL ERROR")) {
          failAndStop(new StockfishError("engine_failed", `Stockfish critical error: ${line.trim()}`))
          return
        }
        const info = parseUciInfo(line, turn)
        if (info !== null) {
          pvByIndex.set(info.multipv, info)
          return
        }
        const bm = parseBestMove(line)
        if (bm.found) {
          if (stopping) {
            failAndStop(new StockfishError("engine_timeout", `Stockfish search timed out after ${moveTimeMs} ms`))
            return
          }
          if (!settled) {
            settled = true
            cleanup()
            resolve(bm.move)
          }
        }
      })

      const offExit = worker.onExit((reason) => {
        failAndStop(new StockfishError("engine_failed", `Stockfish exited unexpectedly: ${reason}`))
      })

      if (request.signal !== undefined) {
        if (request.signal.aborted) {
          onAbort()
          return
        }
        request.signal.addEventListener("abort", onAbort, { once: true })
      }

      try {
        worker.send(`go movetime ${moveTimeMs} depth ${depth}`)
      } catch (error) {
        failAndStop(
          error instanceof StockfishError
            ? error
            : new StockfishError("engine_failed", error instanceof Error ? error.message : String(error)),
        )
      }
    })

    const sortedInfos = [...pvByIndex.values()]
      .filter((entry) => entry.multipv <= multiPv)
      .sort((a, b) => a.multipv - b.multipv)

    const lines: ReadonlyArray<ChessPvLine> = sortedInfos.map((info) => ({
      multipv: info.multipv,
      depth: info.depth,
      score: info.score,
      pvUci: info.pvUci,
      pvSan: pvUciToSan(effectiveFen, info.pvUci),
    }))

    const topDepth = lines[0]?.depth ?? 0
    const bestMoveSan = bestMoveUci === null ? null : (pvUciToSan(effectiveFen, [bestMoveUci])[0] ?? null)

    return {
      fen: effectiveFen,
      bestMoveUci,
      bestMoveSan,
      depth: topDepth,
      lines,
    }
  }
}
