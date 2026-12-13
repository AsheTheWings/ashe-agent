import { Redacted } from "effect"
import { processSources, type Sources } from "@ashe-agent/platform/inputs"
import { normalizeServerUrl, type GlobalOptions } from "./args.ts"
import { resolveCliProcessInputs, type CliInputs } from "./inputs/resolve.ts"

export type { CliInputs }

export class InputValidationError extends Error {
  readonly code = 2
  constructor(readonly lines: ReadonlyArray<string>) {
    super(`invalid inputs\n${lines.join("\n")}`)
  }
}

/**
 * Resolves `cli` inputs through the CLI input schema, layering global CLI
 * flags above process input so every flag honors `ASHE_AGENT_HOME`,
 * `cli.json`, schema validation, and owner-only protected file checks.
 */
export const resolveCliInputs = (
  global: GlobalOptions,
  base: Sources = processSources(),
): CliInputs => {
  const env: Record<string, string | undefined> = { ...base.env }
  if (global.home !== undefined) env.ASHE_AGENT_HOME = global.home
  if (global.config !== undefined) env.ASHE_AGENT_CLI_CONFIG_FILE = global.config
  if (global.server !== undefined) env.ASHE_AGENT_CLI_SERVER_URL = normalizeServerUrl(global.server)
  if (global.tokenFile !== undefined) env.ASHE_AGENT_CLI_TOKEN_FILE = global.tokenFile

  const resolution = resolveCliProcessInputs("cli", { ...base, env })
  if (!resolution.ok) {
    throw new InputValidationError(resolution.issues.map((issue) => `  ${issue.input}: ${issue.problem}`))
  }
  return resolution.inputs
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
