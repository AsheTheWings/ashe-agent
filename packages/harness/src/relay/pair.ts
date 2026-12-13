import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { Redacted, Result } from "effect"
import { readProtectedFile, type Profile, type Sources } from "@ashe-agent/platform/inputs"
import { decodeRelayPairResponse, RELAY_PAIR_PATH } from "@ashe-agent/protocol"
import { validateRelayPairBaseUrl, validateRelayWebSocketUrl } from "./url.ts"

export interface RelayPairArgs {
  readonly url: string
  readonly pairTokenFile: string
  readonly tokenFile?: string
}

export interface RelayPairOutput {
  readonly harnessId: string
  readonly harnessRecordId: string
  readonly relayUrl: string
  readonly tokenFile: string
}

export interface RelayPairFailure {
  readonly exitCode: 1 | 2
  readonly message: string
}

export interface ExecuteRelayPairOptions {
  readonly baseUrl: string
  readonly pairTokenFile: string
  readonly outputTokenFile: string
  readonly profile: Profile
  readonly harnessId: string
  readonly serverRevision: string
  readonly readFile: Sources["readFile"]
  readonly fetch?: typeof globalThis.fetch
  readonly writeTokenFile?: (path: string, content: string) => void
  readonly timeoutMs?: number
}

/** Parses arguments to `ashe-agent relay pair`. */
export const parseRelayPairArgs = (args: ReadonlyArray<string>): Result.Result<RelayPairArgs, string> => {
  let url: string | undefined
  let pairTokenFile: string | undefined
  let tokenFile: string | undefined

  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]!
    const next = args[index + 1]
    if (flag === "--url") {
      if (next === undefined || next.startsWith("--")) return Result.fail("--url requires a value")
      if (url !== undefined) return Result.fail("--url may be passed only once")
      url = next
      index += 1
    } else if (flag === "--pair-token-file") {
      if (next === undefined || next.startsWith("--")) return Result.fail("--pair-token-file requires a value")
      if (pairTokenFile !== undefined) return Result.fail("--pair-token-file may be passed only once")
      pairTokenFile = next
      index += 1
    } else if (flag === "--token-file") {
      if (next === undefined || next.startsWith("--")) return Result.fail("--token-file requires a value")
      if (tokenFile !== undefined) return Result.fail("--token-file may be passed only once")
      tokenFile = next
      index += 1
    } else {
      return Result.fail(`unexpected argument ${flag}`)
    }
  }

  if (url === undefined) return Result.fail("--url is required")
  if (pairTokenFile === undefined) return Result.fail("--pair-token-file is required")
  return Result.succeed({ url, pairTokenFile, ...(tokenFile === undefined ? {} : { tokenFile }) })
}

/** Atomically writes a secret file at mode `0600` using a sibling temp file and rename. */
export const writeProtectedFileAtomic = (path: string, content: string): void => {
  const parent = dirname(path)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const tempPath = join(parent, `.relay-token.${process.pid}.${crypto.randomUUID()}.tmp`)
  let fd: number | null = null
  try {
    fd = openSync(tempPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
    writeFileSync(fd, content, "utf8")
    fchmodSync(fd, 0o600)
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameSync(tempPath, path)
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors while cleaning up after a failed write.
      }
    }
    try {
      unlinkSync(tempPath)
    } catch {
      // Temp file may not have been created yet.
    }
    throw error
  }
}

/**
 * Exchanges a one-time pairing token with a relay hub for a durable connector
 * token, validating TLS on both endpoints and writing the connector token
 * atomically at mode `0600`.
 */
export const executeRelayPair = async (
  options: ExecuteRelayPairOptions,
): Promise<Result.Result<RelayPairOutput, RelayPairFailure>> => {
  const baseUrlCheck = validateRelayPairBaseUrl(options.baseUrl, options.profile)
  if (Result.isFailure(baseUrlCheck)) {
    return Result.fail({ exitCode: 2, message: `invalid inputs\n  --url: ${baseUrlCheck.failure}` })
  }

  const pairTokenRead = readProtectedFile(options.pairTokenFile, options.readFile)
  if (Result.isFailure(pairTokenRead)) {
    return Result.fail({
      exitCode: 2,
      message: `invalid inputs\n  --pair-token-file: ${pairTokenRead.failure}`,
    })
  }
  const pairToken = Redacted.value(pairTokenRead.success)
  if (pairToken.length === 0 || /[\r\n]/.test(pairToken)) {
    return Result.fail({
      exitCode: 2,
      message: "invalid inputs\n  --pair-token-file: must hold a non-empty single-line token",
    })
  }

  const endpoint = `${options.baseUrl.replace(/\/+$/, "")}${RELAY_PAIR_PATH}`
  const fetchFn = options.fetch ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 15_000

  let response: Response
  try {
    response = await fetchFn(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        pairToken,
        harnessId: options.harnessId,
        serverRevision: options.serverRevision,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return Result.fail({ exitCode: 1, message: `relay pairing request failed: ${detail}` })
  }

  if (!response.ok) {
    return Result.fail({ exitCode: 1, message: `relay pairing refused with HTTP ${response.status}` })
  }

  let body: unknown
  try {
    body = await response.json()
  } catch {
    return Result.fail({ exitCode: 1, message: "relay pairing response is not valid JSON" })
  }

  const decoded = decodeRelayPairResponse(body)
  if (Result.isFailure(decoded)) {
    return Result.fail({ exitCode: 1, message: "relay pairing response does not match the pairing contract" })
  }

  const paired = decoded.success
  if (/[\r\n]/.test(paired.connectorToken)) {
    return Result.fail({ exitCode: 1, message: "relay pairing returned an invalid connector token" })
  }

  const relayUrlCheck = validateRelayWebSocketUrl(paired.relayUrl, options.profile)
  if (Result.isFailure(relayUrlCheck)) {
    return Result.fail({ exitCode: 1, message: `relay pairing returned an invalid relayUrl: ${relayUrlCheck.failure}` })
  }

  const writeToken = options.writeTokenFile ?? writeProtectedFileAtomic
  try {
    writeToken(options.outputTokenFile, paired.connectorToken)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return Result.fail({ exitCode: 1, message: `could not write relay token file ${options.outputTokenFile}: ${detail}` })
  }

  return Result.succeed({
    harnessId: options.harnessId,
    harnessRecordId: paired.harnessRecordId,
    relayUrl: paired.relayUrl,
    tokenFile: options.outputTokenFile,
  })
}
