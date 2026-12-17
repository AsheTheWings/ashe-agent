import { createHash, randomBytes } from "node:crypto"
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs"
import { join } from "node:path"
import type { Profile } from "@ashe-agent/platform/inputs"
import { deleteProtectedSecret, secretsDir } from "@ashe-agent/platform/secrets"

/** Maximum size in bytes of `<stateDir>/daemon.log` before rotating to `daemon.log.1`. */
export const DAEMON_LOG_MAX_BYTES = 5 * 1024 * 1024

/** Metadata persisted atomically to `<stateDir>/daemon.json` once the server is listening. */
export interface DaemonMetadata {
  readonly pid: number
  readonly startedAt: number
  readonly listenUrl: string
  readonly controlEndpoint: string
  readonly revision: string
  readonly profile: Profile
}

/** Raised when another live daemon already holds `<stateDir>/daemon.lock`. */
export class DaemonAlreadyRunningError extends Error {
  readonly pid: number
  constructor(pid: number) {
    super(`daemon is already running (pid ${pid})`)
    this.name = "DaemonAlreadyRunningError"
    this.pid = pid
  }
}

export const daemonLockPath = (stateDir: string): string => join(stateDir, "daemon.lock")
export const daemonMetadataPath = (stateDir: string): string => join(stateDir, "daemon.json")
export const daemonLogPath = (stateDir: string): string => join(stateDir, "daemon.log")
export const daemonRotatedLogPath = (stateDir: string): string => join(stateDir, "daemon.log.1")
export const daemonControlTokenPath = (stateDir: string): string => join(secretsDir(stateDir), "control-token")

/**
 * Returns the OS-native owner-only control IPC endpoint for `stateDir`:
 * - POSIX: `<stateDir>/control.sock`
 * - Windows: `\\.\pipe\ashe-agent-<sha256(stateDir).slice(0,16)>`
 */
export const controlEndpointFor = (stateDir: string, platform: NodeJS.Platform = process.platform): string => {
  if (platform === "win32") {
    const hash = createHash("sha256").update(stateDir.toLowerCase()).digest("hex").slice(0, 16)
    return `\\\\.\\pipe\\ashe-agent-${hash}`
  }
  return join(stateDir, "control.sock")
}

/** Returns whether `pid` appears alive on the local host. */
export const isPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === "EPERM"
  }
}

/** Reads `<stateDir>/daemon.json` when present and valid; returns null otherwise. */
export const readDaemonMetadata = (stateDir: string): DaemonMetadata | null => {
  const path = daemonMetadataPath(stateDir)
  if (!existsSync(path)) return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    if (
      typeof record.pid !== "number" ||
      !Number.isInteger(record.pid) ||
      typeof record.startedAt !== "number" ||
      typeof record.listenUrl !== "string" ||
      typeof record.controlEndpoint !== "string" ||
      typeof record.revision !== "string" ||
      (record.profile !== "development" && record.profile !== "production")
    ) {
      return null
    }
    return {
      pid: record.pid,
      startedAt: record.startedAt,
      listenUrl: record.listenUrl,
      controlEndpoint: record.controlEndpoint,
      revision: record.revision,
      profile: record.profile,
    }
  } catch {
    return null
  }
}

/** Atomically writes `<stateDir>/daemon.json` with owner-only permissions on POSIX. */
export const writeDaemonMetadata = (stateDir: string, metadata: DaemonMetadata): void => {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const target = daemonMetadataPath(stateDir)
  const tmp = join(stateDir, `.daemon-${process.pid}-${Date.now()}.tmp`)
  let fd: number | null = null
  try {
    fd = openSync(tmp, "wx", 0o600)
    writeSync(fd, `${JSON.stringify(metadata, null, 2)}\n`, undefined, "utf8")
    closeSync(fd)
    fd = null
    renameSync(tmp, target)
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {}
    }
    try {
      unlinkSync(tmp)
    } catch {}
    throw error
  }
}

const readLockPid = (lockPath: string): number | null => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(lockPath, "utf8"))
    if (typeof parsed === "object" && parsed !== null && typeof (parsed as Record<string, unknown>).pid === "number") {
      return (parsed as { pid: number }).pid
    }
  } catch {}
  return null
}

/** Removes stale lock, metadata, control token, and POSIX control socket files left by a dead daemon. */
export const cleanupStaleDaemonFiles = (stateDir: string, platform: NodeJS.Platform = process.platform): void => {
  for (const path of [daemonLockPath(stateDir), daemonMetadataPath(stateDir)]) {
    try {
      unlinkSync(path)
    } catch {}
  }
  deleteProtectedSecret(daemonControlTokenPath(stateDir))
  if (platform !== "win32") {
    try {
      unlinkSync(controlEndpointFor(stateDir, platform))
    } catch {}
  }
}

export interface DaemonLockHandle {
  readonly lockPath: string
  readonly pid: number
  readonly startedAt: number
  release: () => void
}

/**
 * Acquires the exclusive `<stateDir>/daemon.lock`, recovering stale locks whose
 * owning PID has exited. Throws `DaemonAlreadyRunningError` if a live daemon holds it.
 */
export const acquireDaemonLock = (
  stateDir: string,
  options: { readonly pid?: number; readonly checkPidAlive?: (pid: number) => boolean; readonly platform?: NodeJS.Platform } = {},
): DaemonLockHandle => {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const lockPath = daemonLockPath(stateDir)
  const pid = options.pid ?? process.pid
  const checkAlive = options.checkPidAlive ?? isPidAlive
  const platform = options.platform ?? process.platform
  const startedAt = Date.now()

  const claimAtomic = (): void => {
    const tmpPath = join(stateDir, `.daemon-lock-${pid}-${randomBytes(8).toString("hex")}.tmp`)
    let fd: number | null = null
    try {
      fd = openSync(tmpPath, "wx", 0o600)
      writeSync(fd, `${JSON.stringify({ pid, startedAt })}\n`, undefined, "utf8")
      closeSync(fd)
      fd = null
      linkSync(tmpPath, lockPath)
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {}
      }
      try {
        unlinkSync(tmpPath)
      } catch {}
    }
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      claimAtomic()
      let released = false
      return {
        lockPath,
        pid,
        startedAt,
        release: () => {
          if (released) return
          released = true
          if (readLockPid(lockPath) === pid) {
            try {
              unlinkSync(lockPath)
            } catch {}
          }
          const meta = readDaemonMetadata(stateDir)
          if (meta !== null && meta.pid === pid) {
            try {
              unlinkSync(daemonMetadataPath(stateDir))
            } catch {}
          }
        },
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const existingPid = readLockPid(lockPath)
      if (existingPid !== null && (existingPid === pid || checkAlive(existingPid))) {
        throw new DaemonAlreadyRunningError(existingPid)
      }
      if (attempt === 0) {
        cleanupStaleDaemonFiles(stateDir, platform)
        continue
      }
      throw new DaemonAlreadyRunningError(existingPid ?? -1)
    }
  }
  throw new Error("failed to acquire daemon lock")
}

/** Rotates `<stateDir>/daemon.log` to `daemon.log.1` when it exceeds `maxBytes`. */
export const rotateDaemonLogIfNeeded = (stateDir: string, maxBytes = DAEMON_LOG_MAX_BYTES): void => {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const current = daemonLogPath(stateDir)
  if (!existsSync(current)) return
  try {
    const stat = statSync(current)
    if (stat.size >= maxBytes) {
      const rotated = daemonRotatedLogPath(stateDir)
      try {
        unlinkSync(rotated)
      } catch {}
      renameSync(current, rotated)
    }
  } catch {}
}

/** Returns up to the last `maxLines` lines from the rotating daemon log files. */
export const readDaemonLogTail = (stateDir: string, maxLines = 100): string => {
  const limit = Math.max(1, Math.floor(maxLines))
  const chunks: Array<string> = []
  const current = daemonLogPath(stateDir)
  const rotated = daemonRotatedLogPath(stateDir)
  if (existsSync(rotated)) {
    try {
      chunks.push(readFileSync(rotated, "utf8"))
    } catch {}
  }
  if (existsSync(current)) {
    try {
      chunks.push(readFileSync(current, "utf8"))
    } catch {}
  }
  if (chunks.length === 0) return ""
  const combined = chunks.join("")
  const lines = combined.split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop()
  return lines.slice(-limit).join("\n")
}
