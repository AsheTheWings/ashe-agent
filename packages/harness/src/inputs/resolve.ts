import { Redacted, Result } from "effect"
import {
  createInputResolver,
  readProtectedFile,
  validateTelemetryInputs,
  type FileRead,
  type InputIssue,
  type InputsOf,
  type ResolutionOf,
  type Sources,
} from "@ashe-agent/platform/inputs"
import { modelConfigIssues, type ModelConfig } from "../models/registry.ts"
import { validateRemoteWebSocketUrl } from "../remote/url.ts"
import { catalog, type Catalog, type Process } from "./catalog.ts"

export { readProtectedFile, type FileRead, type InputIssue, type Sources }

export type Inputs<P extends Process> = InputsOf<Catalog, P>
export type Resolution<P extends Process> = ResolutionOf<Catalog, P>

const resolver = createInputResolver<Process, Catalog>(catalog, {
  configFileKey: "configFile",
  validate: ({ process, profile, values, explicitKeys, issues }) => {
    if (process === "serve" || process === "telemetry") {
      validateTelemetryInputs({ explicitKeys, values, issues })
    }
    const related: ReadonlyArray<keyof ModelConfig> = [
      "providers",
      "defaultModel",
      "titles",
      "defaultTitle",
      "auxiliaryModels",
    ]
    if (related.every((key) => Object.hasOwn(values, key))) {
      for (const issue of modelConfigIssues(values as unknown as ModelConfig)) {
        issues.push({ input: catalog[issue.key].env, problem: issue.problem })
      }
    }
    if (process === "serve" && Object.hasOwn(values, "connections")) {
      const connections = values.connections as Readonly<
        Record<string, { readonly url: string; readonly tokenFile: string; readonly enabled?: boolean }>
      >
      for (const [name, entry] of Object.entries(connections)) {
        const checked = validateRemoteWebSocketUrl(entry.url, profile)
        if (Result.isFailure(checked)) {
          issues.push({
            input: catalog.connections.env,
            problem: `connection ${name}'s url ${checked.failure}`,
          })
        }
      }
    }
  },
})

export const resolveInputs = resolver.resolveInputs

/**
 * Reads each provider's protected API key file: the keys by provider id,
 * redacted, or one problem per refused file, naming the provider and the
 * file, never a value.
 */
export const readProviderKeys = (
  providers: Readonly<Record<string, { readonly apiKeyFile: string }>>,
  readFile: Sources["readFile"],
): Result.Result<ReadonlyMap<string, Redacted.Redacted<string>>, ReadonlyArray<InputIssue>> => {
  const keys = new Map<string, Redacted.Redacted<string>>()
  const issues: Array<InputIssue> = []
  for (const [provider, { apiKeyFile }] of Object.entries(providers)) {
    const read = readProtectedFile(apiKeyFile, readFile)
    if (Result.isFailure(read)) {
      issues.push({
        input: catalog.providers.env,
        problem: `the provider ${provider}'s apiKeyFile ${apiKeyFile} ${read.failure}`,
      })
    } else {
      keys.set(provider, read.success)
    }
  }
  return issues.length === 0 ? Result.succeed(keys) : Result.fail(issues)
}

/**
 * Reads every enabled remote connection's protected connector token file,
 * validating non-empty single-line content without printing secret values.
 */
export const readConnectionTokens = (
  connections: Readonly<
    Record<string, { readonly url: string; readonly tokenFile: string; readonly enabled?: boolean }>
  >,
  readFile: Sources["readFile"],
): Result.Result<ReadonlyMap<string, Redacted.Redacted<string>>, ReadonlyArray<InputIssue>> => {
  const tokens = new Map<string, Redacted.Redacted<string>>()
  const issues: Array<InputIssue> = []
  for (const [name, entry] of Object.entries(connections)) {
    if (entry.enabled === false) continue
    const read = readProtectedFile(entry.tokenFile, readFile)
    if (Result.isFailure(read)) {
      issues.push({
        input: catalog.connections.env,
        problem: `connection ${name}'s tokenFile ${entry.tokenFile} ${read.failure}`,
      })
      continue
    }
    const raw = Redacted.value(read.success)
    if (raw.length === 0 || /[\r\n]/.test(raw)) {
      issues.push({
        input: catalog.connections.env,
        problem: `connection ${name}'s tokenFile ${entry.tokenFile} must hold a non-empty single-line connector token`,
      })
      continue
    }
    tokens.set(name, read.success)
  }
  return issues.length === 0 ? Result.succeed(tokens) : Result.fail(issues)
}
