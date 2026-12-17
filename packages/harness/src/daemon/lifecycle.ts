import { closeSync, mkdirSync, openSync } from "node:fs"
import { spawn } from "node:child_process"
import { Redacted, Result } from "effect"
import { readDiskFile, readProtectedFile } from "@ashe-agent/platform/inputs"
import {
  callControlRpc,
  ControlRpcError,
  type DaemonReloadResult,
  type DaemonStatusPayload,
  type DaemonStopResult,
} from "./ipc.ts"
import {
  cleanupStaleDaemonFiles,
  controlEndpointFor,
  daemonControlTokenPath,
  daemonLogPath,
  isPidAlive,
  readDaemonMetadata,
  rotateDaemonLogIfNeeded,
} from "./state.ts"

const POLL_INTERVAL_MS = 50

const waitUntil = async <T>(
  check: () => Promise<T | null>,
  deadlineMs: number,
): Promise<T | null> => {
  const end = Date.now() + deadlineMs
  while (Date.now() < end) {
    const value = await check()
    if (value !== null) return value
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  return await check()
}

const readControlToken = (stateDir: string): string | null => {
  const res = readProtectedFile(daemonControlTokenPath(stateDir), readDiskFile)
  if (Result.isFailure(res)) return null
  return Redacted.value(res.success).trim()
}

/** Queries the live daemon status over control IPC, returning null if stopped. */
export const queryDaemonStatus = async (
  stateDir: string,
  timeoutMs = 2_000,
): Promise<DaemonStatusPayload | null> => {
  const meta = readDaemonMetadata(stateDir)
  const endpoint = meta?.controlEndpoint ?? controlEndpointFor(stateDir)
  const token = readControlToken(stateDir)
  if (token === null) {
    if (meta !== null && !isPidAlive(meta.pid)) {
      cleanupStaleDaemonFiles(stateDir)
    }
    return null
  }
  try {
    return await callControlRpc<DaemonStatusPayload>(endpoint, "daemon.status", token, timeoutMs)
  } catch {
    if (meta !== null && !isPidAlive(meta.pid)) {
      cleanupStaleDaemonFiles(stateDir)
    }
    return null
  }
}

/**
 * Asks a running daemon to hot-reload remote connections from config without dropping sessions.
 * Returns `null` only when no daemon is reachable; rethrows RPC, timeout, or protocol failures.
 */
export const reloadDaemonConnections = async (
  stateDir: string,
  timeoutMs = 5_000,
): Promise<DaemonReloadResult | null> => {
  const meta = readDaemonMetadata(stateDir)
  const endpoint = meta?.controlEndpoint ?? controlEndpointFor(stateDir)
  const token = readControlToken(stateDir)
  if (token === null) {
    return null
  }
  try {
    return await callControlRpc<DaemonReloadResult>(endpoint, "daemon.connections.reload", token, timeoutMs)
  } catch (error) {
    if (error instanceof ControlRpcError && error.kind === "unreachable") {
      return null
    }
    throw error
  }
}

export interface StartDaemonOptions {
  readonly stateDir: string
  readonly command?: ReadonlyArray<string>
  readonly env?: NodeJS.ProcessEnv
  readonly readinessTimeoutMs?: number
}

/**
 * Starts the detached `ashe-agent serve` daemon and waits for readiness over control IPC.
 * If already running and responsive, returns its current status without spawning a second instance.
 */
export const startDaemon = async (options: StartDaemonOptions): Promise<{ readonly status: DaemonStatusPayload; readonly alreadyRunning: boolean }> => {
  const existing = await queryDaemonStatus(options.stateDir)
  if (existing !== null) {
    return { status: existing, alreadyRunning: true }
  }
  const meta = readDaemonMetadata(options.stateDir)
  if (meta !== null && !isPidAlive(meta.pid)) {
    cleanupStaleDaemonFiles(options.stateDir)
  }

  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 })
  rotateDaemonLogIfNeeded(options.stateDir)
  const logFile = daemonLogPath(options.stateDir)
  const logFd = openSync(logFile, "a", 0o600)

  const argv =
    options.command ??
    (Bun.isStandaloneExecutable ? [process.execPath, "serve"] : [process.execPath, Bun.main, "serve"])
  const [executable, ...args] = argv
  if (executable === undefined) {
    closeSync(logFd)
    throw new Error("missing daemon executable")
  }

  let childPid: number | undefined
  let spawnError: Error | null = null
  try {
    const child = spawn(executable, args, {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: options.env ?? process.env,
      windowsHide: true,
    })
    child.once("error", (err) => {
      spawnError = err
    })
    childPid = child.pid
    child.unref()
  } finally {
    closeSync(logFd)
  }

  const deadlineMs = options.readinessTimeoutMs ?? 15_000
  const ready = await waitUntil(async () => {
    if (spawnError !== null) {
      throw new Error(`failed to spawn daemon: ${spawnError.message}`)
    }
    const status = await queryDaemonStatus(options.stateDir, 1_000)
    if (status !== null) return status
    if (childPid !== undefined && !isPidAlive(childPid)) {
      throw new Error(`daemon exited before becoming ready (inspect ${logFile})`)
    }
    return null
  }, deadlineMs)

  if (ready === null) {
    throw new Error(`daemon did not become ready within ${deadlineMs}ms (inspect ${logFile})`)
  }
  return { status: ready, alreadyRunning: false }
}

/** Sends `daemon.stop` over control IPC and waits for clean exit under a bounded deadline. */
export const stopDaemon = async (
  stateDir: string,
  options: { readonly timeoutMs?: number } = {},
): Promise<{ readonly stopped: boolean; readonly pid: number | null }> => {
  const meta = readDaemonMetadata(stateDir)
  const status = await queryDaemonStatus(stateDir, 2_000)
  if (status === null) {
    if (meta !== null && !isPidAlive(meta.pid)) {
      cleanupStaleDaemonFiles(stateDir)
    }
    return { stopped: false, pid: null }
  }
  const endpoint = status.controlEndpoint
  const pid = status.pid
  const token = readControlToken(stateDir)
  if (token === null) {
    throw new ControlRpcError("rpc", "missing or unreadable daemon control token")
  }
  try {
    await callControlRpc<DaemonStopResult>(endpoint, "daemon.stop", token, 3_000)
  } catch {
    // Daemon may close the control socket immediately while shutting down.
  }

  const deadlineMs = options.timeoutMs ?? 10_000
  const exited = await waitUntil(async () => (!isPidAlive(pid) ? true : null), deadlineMs)
  if (exited !== true) {
    throw new Error(`daemon (pid ${pid}) did not exit within ${deadlineMs}ms`)
  }
  cleanupStaleDaemonFiles(stateDir)
  return { stopped: true, pid }
}
