import { Redacted, Result } from "effect"
import { readProtectedFile, type Profile, type Sources } from "@ashe-agent/platform/inputs"
import { writeProtectedSecret } from "@ashe-agent/platform/secrets"
import { decodeRelayPairResponse, RELAY_PAIR_PATH } from "@ashe-agent/protocol"
import { validateRelayPairBaseUrl, validateRelayWebSocketUrl } from "./url.ts"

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
  readonly pairToken?: string
  readonly pairTokenFile?: string
  readonly outputTokenFile: string
  readonly profile: Profile
  readonly harnessId: string
  readonly serverRevision: string
  readonly readFile: Sources["readFile"]
  readonly fetch?: typeof globalThis.fetch
  readonly writeTokenFile?: (path: string, content: string) => void
  readonly timeoutMs?: number
}

/** Derives a safe default connection name from an `http(s)://` hub URL's hostname. */
export const deriveConnectionName = (baseUrl: string): string => {
  try {
    const parsed = new URL(baseUrl)
    const raw = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "")
    const sanitized = raw.replace(/[^a-z0-9._-]/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 64)
    return sanitized.length > 0 ? sanitized : "remote"
  } catch {
    return "remote"
  }
}

/**
 * Exchanges a one-time pairing token with a remote hub for a durable connector
 * token, validating TLS on both endpoints and writing the connector token
 * using OS-native app-managed secret protection (`0600` on POSIX, DPAPI + owner-only
 * NTFS DACL on Windows).
 */
export const executeRelayPair = async (
  options: ExecuteRelayPairOptions,
): Promise<Result.Result<RelayPairOutput, RelayPairFailure>> => {
  const baseUrlCheck = validateRelayPairBaseUrl(options.baseUrl, options.profile)
  if (Result.isFailure(baseUrlCheck)) {
    return Result.fail({ exitCode: 2, message: `invalid inputs\n  url: ${baseUrlCheck.failure}` })
  }

  let pairToken: string
  if (options.pairToken !== undefined) {
    pairToken = options.pairToken.trim()
    if (pairToken.length === 0 || /[\r\n]/.test(pairToken)) {
      return Result.fail({
        exitCode: 2,
        message: "invalid inputs\n  pairing token: must be a non-empty single-line token",
      })
    }
  } else if (options.pairTokenFile !== undefined) {
    const pairTokenRead = readProtectedFile(options.pairTokenFile, options.readFile)
    if (Result.isFailure(pairTokenRead)) {
      return Result.fail({
        exitCode: 2,
        message: `invalid inputs\n  --pair-token-file: ${pairTokenRead.failure}`,
      })
    }
    pairToken = Redacted.value(pairTokenRead.success).trim()
    if (pairToken.length === 0 || /[\r\n]/.test(pairToken)) {
      return Result.fail({
        exitCode: 2,
        message: "invalid inputs\n  --pair-token-file: must hold a non-empty single-line token",
      })
    }
  } else {
    return Result.fail({
      exitCode: 2,
      message: "invalid inputs\n  pairing token: provide a token interactively or via --pair-token-file",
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
    return Result.fail({ exitCode: 1, message: `pairing request failed: ${detail}` })
  }

  if (!response.ok) {
    return Result.fail({ exitCode: 1, message: `pairing refused with HTTP ${response.status}` })
  }

  let body: unknown
  try {
    body = await response.json()
  } catch {
    return Result.fail({ exitCode: 1, message: "pairing response is not valid JSON" })
  }

  const decoded = decodeRelayPairResponse(body)
  if (Result.isFailure(decoded)) {
    return Result.fail({ exitCode: 1, message: "pairing response does not match the pairing contract" })
  }

  const paired = decoded.success
  if (/[\r\n]/.test(paired.connectorToken)) {
    return Result.fail({ exitCode: 1, message: "pairing returned an invalid connector token" })
  }

  const relayUrlCheck = validateRelayWebSocketUrl(paired.relayUrl, options.profile)
  if (Result.isFailure(relayUrlCheck)) {
    return Result.fail({ exitCode: 1, message: `pairing returned an invalid relayUrl: ${relayUrlCheck.failure}` })
  }

  const writeToken = options.writeTokenFile ?? ((path: string, content: string) => writeProtectedSecret(path, content))
  try {
    writeToken(options.outputTokenFile, paired.connectorToken)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return Result.fail({ exitCode: 1, message: `could not write connector token file ${options.outputTokenFile}: ${detail}` })
  }

  return Result.succeed({
    harnessId: options.harnessId,
    harnessRecordId: paired.harnessRecordId,
    relayUrl: paired.relayUrl,
    tokenFile: options.outputTokenFile,
  })
}
