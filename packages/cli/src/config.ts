import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Redacted } from "effect"
import { processSources, readDiskFile } from "@ashe-agent/harness/inputs"
import { readProtectedFile, resolveInputs, type Inputs, type Sources } from "@ashe-agent/harness/inputs/resolve"
import type { Sender } from "@ashe-agent/protocol"
import { normalizeServerUrl, type GlobalOptions } from "./args.ts"

export class InputValidationError extends Error {
  readonly code = 2
  constructor(readonly lines: ReadonlyArray<string>) {
    super(`invalid inputs\n${lines.join("\n")}`)
  }
}

export type CliInputs = Inputs<"cli">

export interface StoredAuth {
  readonly serverUrl: string
  readonly accessToken: string
  readonly accessTokenExpiresAt: number
  readonly refreshToken: string
  readonly refreshTokenExpiresAt: number
  readonly principal: Sender
}

/**
 * Resolves `cli` inputs through the repository's input schema, layering
 * global CLI flags above process input so every flag honors `ASHE_AGENT_HOME`,
 * `config.json`, schema validation, and owner-only protected file checks.
 */
export const resolveCliInputs = (
  global: GlobalOptions,
  base: Sources = processSources(),
): CliInputs => {
  const env: Record<string, string | undefined> = { ...base.env }
  if (global.home !== undefined) env.ASHE_AGENT_HOME = global.home
  if (global.config !== undefined) env.ASHE_AGENT_CONFIG_FILE = global.config
  if (global.server !== undefined) env.ASHE_AGENT_CLI_SERVER_URL = normalizeServerUrl(global.server)
  if (global.origin !== undefined) env.ASHE_AGENT_CLI_ORIGIN = global.origin
  if (global.tokenFile !== undefined) env.ASHE_AGENT_CLI_TOKEN_FILE = global.tokenFile

  const resolution = resolveInputs("cli", { ...base, env })
  if (!resolution.ok) {
    throw new InputValidationError(resolution.issues.map((issue) => `  ${issue.input}: ${issue.problem}`))
  }
  return resolution.inputs
}

export const deriveHttpBase = (wsUrl: string): string => {
  const url = new URL(wsUrl)
  url.protocol = url.protocol === "wss:" ? "https:" : "http:"
  url.pathname = url.pathname.replace(/\/v1\/ws\/?$/, "")
  return url.toString().replace(/\/+$/, "")
}

export const deriveOrigin = (wsUrl: string, configuredOrigin: string | null): string => {
  if (configuredOrigin !== null) return configuredOrigin
  const url = new URL(deriveHttpBase(wsUrl))
  return url.origin
}

export const authStatePath = (cliStateDir: string): string => join(cliStateDir, "auth.json")

/** Reads a protected file on disk enforcing 0600 owner-only permissions. */
export const readOwnerOnlySecret = (path: string, label: string): string => {
  const res = readProtectedFile(path, readDiskFile)
  if (res._tag === "Failure") {
    throw new InputValidationError([`  ${label}: ${res.failure}`])
  }
  return Redacted.value(res.success)
}

export const loadStoredAuth = (cliStateDir: string, serverUrl: string): StoredAuth | null => {
  const file = authStatePath(cliStateDir)
  if (!existsSync(file)) return null
  const stat = statSync(file)
  if ((stat.mode & 0o077) !== 0) {
    throw new InputValidationError([`  ${file}: auth state file must be owner-only (0600)`])
  }
  let parsed: Partial<StoredAuth>
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<StoredAuth>
  } catch {
    throw new InputValidationError([`  ${file}: auth state file is not valid JSON`])
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof parsed.serverUrl !== "string" ||
    typeof parsed.accessToken !== "string" ||
    typeof parsed.refreshToken !== "string" ||
    typeof parsed.accessTokenExpiresAt !== "number" ||
    typeof parsed.refreshTokenExpiresAt !== "number"
  ) {
    throw new InputValidationError([`  ${file}: auth state file is malformed`])
  }
  if (parsed.serverUrl !== serverUrl) return null
  return parsed as StoredAuth
}

export const saveStoredAuth = (cliStateDir: string, auth: StoredAuth) => {
  mkdirSync(cliStateDir, { recursive: true, mode: 0o700 })
  const file = authStatePath(cliStateDir)
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmp, JSON.stringify(auth, null, 2) + "\n", { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, file)
}

export const clearStoredAuth = (cliStateDir: string): boolean => {
  const file = authStatePath(cliStateDir)
  if (!existsSync(file)) return false
  rmSync(file, { force: true })
  return true
}

/** Extracts the exact byte-for-byte API token if configured via `cliTokenFile`. */
export const configuredApiToken = (inputs: CliInputs): string | null => {
  if (inputs.cliToken === null) return null
  const value = Redacted.value(inputs.cliToken)
  if (value.length === 0) {
    throw new InputValidationError(["  ASHE_AGENT_CLI_TOKEN_FILE: must not be empty"])
  }
  return value
}
