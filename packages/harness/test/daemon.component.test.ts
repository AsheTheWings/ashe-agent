import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  acquireDaemonLock,
  controlEndpointFor,
  DaemonAlreadyRunningError,
  daemonLogPath,
  daemonRotatedLogPath,
  readDaemonLogTail,
  readDaemonMetadata,
  rotateDaemonLogIfNeeded,
  writeDaemonMetadata,
} from "../src/daemon/index.ts"

describe("daemon lock, metadata, and rotating logs", () => {
  test("acquires exclusive lock, rejects live PID, and recovers stale PID", () => {
    const dir = mkdtempSync(join(tmpdir(), "ashe-dlock-"))
    try {
      const first = acquireDaemonLock(dir, { pid: 11111, checkPidAlive: (pid) => pid === 11111 })
      expect(() => acquireDaemonLock(dir, { pid: 11111, checkPidAlive: () => false })).toThrow(
        DaemonAlreadyRunningError,
      )
      expect(() => acquireDaemonLock(dir, { pid: 22222, checkPidAlive: (pid) => pid === 11111 })).toThrow(
        DaemonAlreadyRunningError,
      )
      // Simulate crashed PID 11111 (no longer alive): stale lock is recovered automatically.
      const recovered = acquireDaemonLock(dir, { pid: 22222, checkPidAlive: () => false })
      expect(recovered.pid).toBe(22222)
      writeDaemonMetadata(dir, {
        pid: 22222,
        startedAt: recovered.startedAt,
        listenUrl: "ws://127.0.0.1:7430/v1/ws",
        controlEndpoint: controlEndpointFor(dir, "linux"),
        revision: "rev-1",
        profile: "production",
      })
      expect(readDaemonMetadata(dir)?.pid).toBe(22222)
      // Releasing stale first handle does not clobber recovered lock or metadata.
      first.release()
      expect(readDaemonMetadata(dir)?.pid).toBe(22222)
      recovered.release()
      expect(readDaemonMetadata(dir)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("rotates daemon.log when exceeding ceiling and tails bounded lines across files", () => {
    const dir = mkdtempSync(join(tmpdir(), "ashe-dlog-"))
    try {
      const log = daemonLogPath(dir)
      writeFileSync(log, "line1\nline2\nline3\n", "utf8")
      rotateDaemonLogIfNeeded(dir, 10)
      expect(existsSync(daemonRotatedLogPath(dir))).toBe(true)
      expect(existsSync(log)).toBe(false)
      writeFileSync(log, "line4\nline5\n", "utf8")
      expect(readDaemonLogTail(dir, 3)).toBe("line3\nline4\nline5")
      expect(readDaemonLogTail(dir, 2)).toBe("line4\nline5")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
