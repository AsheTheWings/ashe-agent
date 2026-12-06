import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"

export interface LocalServerHandle {
  readonly wsUrl: string
  readonly token: string
  readonly stop: () => Promise<void>
}

export interface LocalHarnessCommand {
  readonly executable: string
  readonly prefixArgs: ReadonlyArray<string>
}

/**
 * Resolves the `ashe-agent` server command to spawn for `aa exec --local`:
 * explicit flag/config path, sibling binary next to standalone `aa`,
 * workspace harness entry when running under Bun from source, or `ashe-agent` on PATH.
 */
export const resolveHarnessCommand = (explicitBin: string | null): LocalHarnessCommand => {
  if (explicitBin !== null) {
    return { executable: explicitBin, prefixArgs: [] }
  }
  if (Bun.isStandaloneExecutable) {
    const sibling = join(dirname(process.execPath), "ashe-agent")
    if (existsSync(sibling)) return { executable: sibling, prefixArgs: [] }
  } else {
    const workspaceEntry = join(import.meta.dir, "..", "..", "harness", "src", "main.ts")
    if (existsSync(workspaceEntry)) {
      return { executable: process.execPath, prefixArgs: [workspaceEntry] }
    }
  }
  return { executable: "ashe-agent", prefixArgs: [] }
}

const drainStream = (stream: ReadableStream<Uint8Array>, sink?: Array<string>) => {
  void (async () => {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        if (sink !== undefined && sink.length < 64) sink.push(decoder.decode(chunk.value, { stream: true }))
      }
    } catch {
      // Ignore stream errors on shutdown.
    } finally {
      try {
        reader.releaseLock()
      } catch {}
    }
  })()
}

const readFirstWsUrlLine = async (
  stream: ReadableStream<Uint8Array>,
  deadlineMs: number,
  stderrChunks: Array<string>,
): Promise<string> => {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  const deadline = Date.now() + deadlineMs
  try {
    for (;;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw new Error(
          `timed out waiting for local ashe-agent serve URL${stderrChunks.length > 0 ? `\n${stderrChunks.join("")}` : ""}`,
        )
      }
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true, value: undefined }), remaining),
        ),
      ])
      if (next.done) {
        if (Date.now() >= deadline) {
          throw new Error(
            `timed out waiting for local ashe-agent serve URL${stderrChunks.length > 0 ? `\n${stderrChunks.join("")}` : ""}`,
          )
        }
        break
      }
      buffer += decoder.decode(next.value, { stream: true })
      let newline = buffer.indexOf("\n")
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (line.startsWith("ws://") || line.startsWith("wss://")) return line
        newline = buffer.indexOf("\n")
      }
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {}
  }
  throw new Error(
    `local ashe-agent serve exited before printing its WebSocket URL${stderrChunks.length > 0 ? `\n${stderrChunks.join("")}` : ""}`,
  )
}

/**
 * Runs `ashe-agent migrate`, mints an ephemeral API token, and starts a
 * loopback API-token-only `ashe-agent serve` on port 0 scoped to the active
 * `ASHE_AGENT_HOME` and config inputs. `stop()` shares one teardown promise
 * so concurrent callers await process termination and token revocation.
 */
export const startLocalHarnessServer = async (opts: {
  readonly harnessBin: string | null
  readonly home: string | null
  readonly configFile: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly startupTimeoutMs?: number
}): Promise<LocalServerHandle> => {
  const cmd = resolveHarnessCommand(opts.harnessBin)
  const sourceEnv = opts.env ?? process.env
  const baseEnv: Record<string, string | undefined> = {
    ...sourceEnv,
    ASHE_AGENT_PROFILE: "development",
    ASHE_AGENT_API_TOKEN_ONLY: "true",
    ASHE_AGENT_CONFIG_FILE: opts.configFile,
    ASHE_AGENT_LISTEN_HOST: "127.0.0.1",
    ASHE_AGENT_LISTEN_PORT: "0",
  }
  if (opts.home !== null) baseEnv.ASHE_AGENT_HOME = opts.home

  const runSync = (subArgs: ReadonlyArray<string>) => {
    const res = Bun.spawnSync([cmd.executable, ...cmd.prefixArgs, ...subArgs], {
      env: baseEnv,
      stdout: "pipe",
      stderr: "pipe",
    })
    return {
      code: res.exitCode ?? 1,
      stdout: res.stdout.toString("utf8"),
      stderr: res.stderr.toString("utf8"),
    }
  }

  const migrated = runSync(["migrate"])
  if (migrated.code !== 0) {
    throw new Error(
      `local ashe-agent migrate failed (exit ${migrated.code}): ${migrated.stderr.trim() || migrated.stdout.trim()}`,
    )
  }

  const tokenName = `aa-exec-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`
  const created = runSync(["token", "create", tokenName])
  if (created.code !== 0) {
    throw new Error(
      `local ashe-agent token create failed (exit ${created.code}): ${created.stderr.trim() || created.stdout.trim()}`,
    )
  }
  const token = created.stdout.trim()
  if (token.length === 0) {
    throw new Error("local ashe-agent token create returned an empty token")
  }

  const revokeToken = () => {
    try {
      runSync(["token", "revoke", tokenName])
    } catch {
      // Best-effort cleanup of ephemeral token.
    }
  }

  const proc = Bun.spawn([cmd.executable, ...cmd.prefixArgs, "serve"], {
    env: baseEnv,
    stdout: "pipe",
    stderr: "pipe",
  })
  const stderrChunks: Array<string> = []
  drainStream(proc.stderr, stderrChunks)

  let wsUrl: string
  try {
    wsUrl = await readFirstWsUrlLine(proc.stdout, opts.startupTimeoutMs ?? 20_000, stderrChunks)
  } catch (error) {
    try {
      proc.kill("SIGTERM")
    } catch {}
    await proc.exited
    revokeToken()
    throw error
  }
  drainStream(proc.stdout)

  let stopPromise: Promise<void> | null = null
  const stop = (): Promise<void> => {
    if (stopPromise !== null) return stopPromise
    stopPromise = (async () => {
      try {
        proc.kill("SIGTERM")
      } catch {}
      await Promise.race([proc.exited, Bun.sleep(5_000)])
      try {
        proc.kill("SIGKILL")
      } catch {}
      await proc.exited
      revokeToken()
    })()
    return stopPromise
  }

  return { wsUrl, token, stop }
}
